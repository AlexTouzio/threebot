// Import routes: /api/import/*. MCP servers from your other agents, existing agent sessions adopted as Bots,
// and OpenClaw / Hermes workspaces (preview first, then import what the user picked). Values typed for an
// MCP server are secrets: they go to T3 as such and failures here never echo or log them.
//
// Not wired yet: the gateway mounts `createImportRoutes(...).handle` next to the other route modules.
import type { IncomingMessage } from "node:http";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";
import { isFeatureUnsupported } from "../../shared/t3-features.mts";
import type { McpServerInput } from "../mcp-servers.mts";
import type { AgentSession, T3ExtendedRpc } from "../t3-extended-rpc.mts";
import {
  IMPORT_LIMITS, importWorkspace, planAgentMcpImports, planToServerInput, previewWorkspace,
  type ImportedSkillFile, type WorkspaceImportTarget, type WorkspacePreview, type WorkspaceSource,
} from "../importers.mts";

export type ImportRoutesOptions = {
  rpc: Pick<T3ExtendedRpc, "agentMcpServers" | "agentSessions">;
  /** The environment's MCP servers (`McpServers.list`), for free names. */
  mcpNames: () => Promise<string[]>;
  /** Save one server (`McpServers.save`). */
  saveMcp: (name: string, input: McpServerInput) => Promise<unknown>;
  /** Make a Bot from an imported T3 thread, history and all. */
  adoptSession: (input: { threadId: string; title: string; agent: string; workspaceRoot: string | null }) => Promise<{ slug: string }>;
  workspace: WorkspaceImportTarget;
  /** Folders the workspace importers may read under (default: the home folder). */
  allowedRoots?: readonly string[];
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
};

const bad = (message: string, status = 400) => Object.assign(new Error(message), { status });
const SOURCES = new Set<WorkspaceSource>(["openclaw", "hermes"]);

/** A skill as the browser is shown it: its name, and the paths of the files that come with it. */
type PreviewSkill = { name: string; files?: Array<{ path: string }> };

/**
 * The preview the browser gets: what each Bot would bring, and the paths of its skill files, but never their
 * text. A skill folder can be megabytes of scripts, and the import reads the disk again anyway.
 */
function forBrowser(preview: WorkspacePreview) {
  return {
    ...preview,
    bots: preview.bots.map((bot) => ({
      ...bot,
      skills: bot.skills.map((skill): PreviewSkill => (skill.files?.length
        ? { name: skill.name, files: skill.files.map((file: ImportedSkillFile) => ({ path: file.path })) }
        : { name: skill.name })),
    })),
  };
}

export function createImportRoutes(options: ImportRoutesOptions) {
  const { rpc, send, readBody, requireJson } = options;
  const router = createRouter();
  const safe = (handler: (ctx: RouteContext) => Promise<unknown>) => async (ctx: RouteContext) => {
    try { return send(ctx.res, 200, await handler(ctx), { "cache-control": "no-store" }); }
    catch (error) {
      if (isFeatureUnsupported(error)) return send(ctx.res, 200, { supported: false, feature: error.feature }, { "cache-control": "no-store" });
      const status = Number((error as { status?: number }).status) || 500;
      return send(ctx.res, status, { error: status === 500 ? "Something went wrong importing." : String((error as Error).message) });
    }
  };
  const body = async (req: IncomingMessage, limit = 256 * 1024): Promise<Record<string, unknown>> => {
    requireJson(req);
    const value = await readBody(req, limit);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw bad("Send a JSON object.");
    return value as Record<string, unknown>;
  };
  const source = (value: unknown): WorkspaceSource => {
    if (!SOURCES.has(value as WorkspaceSource)) throw bad("Choose OpenClaw or Hermes.");
    return value as WorkspaceSource;
  };
  const root = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
  /** The Bots picked: plain keys, in order and once each. Anything else is a browser bug, not a folder. */
  const workspaceKeys = (value: unknown): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every((key) => typeof key === "string" && key.trim() && key.length <= 200)) throw bad("Choose the Bots to import.");
    return [...new Set(value as string[])];
  };

  const plans = async () => planAgentMcpImports(await rpc.agentMcpServers(), await options.mcpNames());

  router.get("/api/import/agent-mcp-servers", safe(async () => ({ supported: true, servers: await plans() })));
  router.post("/api/import/agent-mcp-servers", safe(async ({ req }) => {
    const value = await body(req);
    const picks = Array.isArray(value.items) ? value.items : [];
    if (!picks.length) throw bad("Choose at least one server.");
    // Plans are made again here: the browser only names which ones and the values to enter.
    const byKey = new Map((await plans()).map((plan) => [plan.key, plan]));
    const saved: string[] = [];
    for (const pick of picks.slice(0, 50)) {
      const record = pick && typeof pick === "object" ? pick as Record<string, unknown> : {};
      const plan = byKey.get(String(record.key ?? ""));
      if (!plan) throw bad("That server isn't offered any more. Refresh the list.", 409);
      const values = record.values && typeof record.values === "object" && !Array.isArray(record.values) ? record.values as Record<string, unknown> : {};
      await options.saveMcp(plan.name, planToServerInput(plan, values));
      saved.push(plan.name);
    }
    return { saved };
  }));

  router.get("/api/import/agent-sessions", safe(async () => ({ supported: true, sessions: await rpc.agentSessions.scan() })));
  router.post("/api/import/agent-sessions", safe(async ({ req }) => {
    const ids = (await body(req)).ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 || !ids.every((id) => typeof id === "string" && id.length <= 200)) throw bad("Choose up to 50 sessions.");
    const scanned = new Map<string, AgentSession>((await rpc.agentSessions.scan()).map((session) => [session.id, session]));
    const { imported } = await rpc.agentSessions.import(ids as string[]);
    const bots = [];
    for (const { id, threadId } of imported) {
      const session = scanned.get(id);
      const { slug } = await options.adoptSession({ threadId, title: session?.title ?? "Imported session", agent: session?.agent ?? "agent", workspaceRoot: session?.workspaceRoot ?? null });
      bots.push({ id, threadId, slug });
    }
    return { bots };
  }));

  router.post("/api/import/workspace/preview", safe(async ({ req }) => {
    const value = await body(req, 16 * 1024);
    return { preview: forBrowser(await previewWorkspace(source(value.source), root(value.root), options.allowedRoots)) };
  }));
  router.post("/api/import/workspace", safe(async ({ req }) => {
    const value = await body(req, 16 * 1024);
    const picked = workspaceKeys(value.keys);
    if (!picked.length) throw bad("Choose at least one Bot to import.");
    if (picked.length > IMPORT_LIMITS.bots) throw bad(`Choose up to ${IMPORT_LIMITS.bots} Bots to import.`);
    return importWorkspace({ source: source(value.source), root: root(value.root), keys: picked, allowedRoots: options.allowedRoots }, options.workspace);
  }));

  return { handle: router.handle };
}
