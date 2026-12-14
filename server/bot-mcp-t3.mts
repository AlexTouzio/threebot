// A Bot's own tool servers (`bot`, and `executor` when it is configured), registered in T3 Code's settings
// instead of written to dotfiles in the Bot's folder. T3 Code with MCP server settings (late 2026) keeps them
// in `projectSettingsOverrides[projectId].mcpServers`, moves the `Authorization` header to its secret store
// (`sensitive: true`), and hands them to the sessions of the harnesses it drives: Claude, Codex, Grok, OpenCode
// and ACP agents. Pi is not one of them: it reads `.pi/mcp.json`, which the gateway keeps writing for Pi Bots.
// The settings path also works for a Bot on another machine, where the gateway can't write files at all.
//
// Older T3 Code has no `mcpServers` setting: `syncBotMcpViaT3` then answers `{ managedByT3: false }` and the
// caller keeps writing `.mcp.json` / `.codex/config.toml` as before.
import { createHash } from "node:crypto";
import { updateProjectSettingsEntry } from "./t3-project-settings.mts";

/** The part of the environment pool this needs (EnvironmentPool satisfies it). */
export type SettingsPool = {
  call: <T = unknown>(environmentId: string | null | undefined, tag: string, payload?: object, timeoutMs?: number) => Promise<T>;
};

/** An HTTP MCP server as the gateway writes it into `.mcp.json` (see executorMcpDefinition). */
export type HttpMcpDefinition = { type?: string; url: string; headers?: Record<string, string> };

/** The names the Bot's own servers use; the user's other project servers are never touched. */
export const BOT_SERVER = "bot";
export const EXECUTOR_SERVER = "executor";

/** Headers whose value is a credential and so goes to T3's secret store. */
const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|x-api-key|api-key)$|token|secret|key/i;
const PROJECT_ID = /^[\w:.-]{1,256}$/;

type T3Variable = { name: string; value: string; sensitive?: boolean; valueRedacted?: boolean };
type T3Entry = { enabled?: boolean; transport?: { type: string; url?: string; headers?: T3Variable[]; [key: string]: unknown } };

const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });
const isRecord = (value: unknown): value is Record<string, any> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Whether this T3 Code's settings carry MCP servers (T3 Code before late 2026 doesn't). */
export function supportsMcpSettings(settings: unknown): boolean {
  return isRecord(settings) && isRecord(settings.mcpServers);
}

/** The T3 settings entry for one HTTP server, with every credential header marked sensitive. */
export function t3HttpEntry(definition: HttpMcpDefinition): T3Entry {
  const headers = Object.entries(definition.headers ?? {}).map(([name, value]) => ({ name, value: String(value), sensitive: SECRET_HEADER.test(name) }));
  return { enabled: true, transport: { type: "http", url: definition.url, headers } };
}

/**
 * A digest of what would be registered, secrets included, so a caller can skip a write that changes nothing.
 * T3 never gives a stored secret back, so reading its settings can't tell whether a token rotated.
 */
export function botMcpFingerprint(servers: Record<string, HttpMcpDefinition | null>): string {
  const sorted = Object.keys(servers).sort().map((name) => [name, servers[name] ? { url: servers[name]!.url, headers: Object.entries(servers[name]!.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)) } : null]);
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

export type SyncBotMcpResult =
  | { managedByT3: false }
  | { managedByT3: true; changed: boolean; fingerprint: string };

/**
 * Registers the Bot's `bot` server (and `executor`, or removes a stale one when it isn't configured) in its
 * T3 project's settings on `environmentId`. Returns `{ managedByT3: false }` when that T3 Code can't hold MCP
 * servers, or can't be read: the caller then writes the legacy dotfiles.
 *
 * `previousFingerprint`: the fingerprint a previous sync returned. When it matches, and T3 still has both
 * entries, nothing is written.
 */
export async function syncBotMcpViaT3({
  pool,
  environmentId,
  projectId,
  botMcpUrl,
  botToken,
  executor,
  previousFingerprint,
  timeoutMs = 15_000,
}: {
  pool: SettingsPool;
  environmentId: string | null | undefined;
  projectId: string;
  botMcpUrl: string;
  botToken: string;
  /** The Executor server definition, or null/undefined when Executor isn't configured (any old one is removed). */
  executor?: HttpMcpDefinition | null;
  previousFingerprint?: string | null;
  timeoutMs?: number;
}): Promise<SyncBotMcpResult> {
  if (!PROJECT_ID.test(projectId)) throw failure("Invalid project.");
  if (!/^https?:\/\//i.test(botMcpUrl)) throw failure("The Bot tools URL must start with http:// or https://.");
  if (!botToken) throw failure("The Bot needs a token for its tools.");
  const desired: Record<string, HttpMcpDefinition | null> = {
    [BOT_SERVER]: { type: "http", url: botMcpUrl, headers: { Authorization: `Bearer ${botToken}` } },
    [EXECUTOR_SERVER]: executor ?? null,
  };
  const fingerprint = botMcpFingerprint(desired);
  // Read and write in one turn for this project, so a skill or MCP switch saved meanwhile isn't sent back stale.
  const result = await updateProjectSettingsEntry<SyncBotMcpResult>({
    call: (environment, tag, payload) => pool.call(environment, tag, payload, timeoutMs),
    environmentId,
    projectId,
    // Never echo T3's message: it could repeat the token the request carried.
    writeFailure: "T3 Code didn't save the Bot's tools.",
    change: (settings, current) => {
      if (!supportsMcpSettings(settings)) return { write: false, value: { managedByT3: false } };
      const servers: Record<string, T3Entry> = { ...(isRecord(current.mcpServers) ? current.mcpServers : {}) };
      const registered = (name: string) => {
        const entry = servers[name];
        return Boolean(entry && entry.transport?.type === "http" && entry.transport.url === desired[name]?.url);
      };
      const upToDate = previousFingerprint === fingerprint
        && registered(BOT_SERVER)
        && (desired[EXECUTOR_SERVER] ? registered(EXECUTOR_SERVER) : !(EXECUTOR_SERVER in servers));
      if (upToDate) return { write: false, value: { managedByT3: true, changed: false, fingerprint } };
      for (const [name, definition] of Object.entries(desired)) {
        if (definition) servers[name] = t3HttpEntry(definition);
        else delete servers[name];
      }
      // T3 replaces a project's whole entry, so the rest of it goes back as read (redacted secrets stay stored).
      return { write: true, entry: { ...current, mcpServers: servers }, value: { managedByT3: true, changed: true, fingerprint } };
    },
  });
  return result.value!;
}

/**
 * Takes the Bot's own servers out of its T3 project's settings (when the Bot is deleted or turned back into a
 * plain project). Returns false when that T3 Code has no MCP settings, so there was nothing to remove there.
 */
export async function clearBotMcpViaT3({ pool, environmentId, projectId, timeoutMs = 15_000 }: {
  pool: SettingsPool; environmentId: string | null | undefined; projectId: string; timeoutMs?: number;
}): Promise<boolean> {
  if (!PROJECT_ID.test(projectId)) throw failure("Invalid project.");
  const result = await updateProjectSettingsEntry<boolean>({
    call: (environment, tag, payload) => pool.call(environment, tag, payload, timeoutMs),
    environmentId,
    projectId,
    writeFailure: "T3 Code didn't remove the Bot's tools.",
    change: (settings, current) => {
      if (!supportsMcpSettings(settings)) return { write: false, value: false };
      if (!isRecord(current.mcpServers)) return { write: false, value: true };
      if (!(BOT_SERVER in current.mcpServers) && !(EXECUTOR_SERVER in current.mcpServers)) return { write: false, value: true };
      const servers = { ...current.mcpServers };
      delete servers[BOT_SERVER];
      delete servers[EXECUTOR_SERVER];
      return { write: true, entry: { ...current, mcpServers: servers }, value: true };
    },
  });
  return result.value!;
}
