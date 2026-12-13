// External memory routes: the provider settings, the per-Bot switch, the exact outgoing call as a
// preview, and the owner's MCP server tools to pick a mapping from. Secrets never appear in an
// answer: a credential is named by its Vault item id, and every value here is masked or a name.
import type { IncomingMessage } from "node:http";
import { withFileLock } from "../file-lock.mts";
import { writeJson } from "../gateway-http.mts";
import type { Bot } from "../main-bot.mts";
import {
  RETAIN_NAMESPACE, botNamespace, endpointCarriesNamespace, externalMemoryBotConfig, externalMemorySettings, externalMemorySettingsPatch,
  namespaceConflict, retainDestinationFingerprint, retainDestinationKey, retainEnabled, retainEndpoint, type ExternalMemoryBotConfig,
} from "../../shared/external-memory.mts";
import { previewRetainCall, type RetainVault } from "../external-memory.mts";
import { pinnedFetch } from "../external-fetch.mts";
import { listRetainTools, McpRetainError, suggestRetainMapping } from "../mcp-retain.mts";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";

/** What the routes need from the worker: settings or a Bot's switch changed, re-read them. */
export type ExternalMemoryWorkerLink = { refresh: () => Promise<unknown>; recordEnabled: (slug: string) => Promise<string> };

const bad = (message: string, status = 400) => Object.assign(new Error(message), { status });

export function createExternalMemoryRoutes({
  settingsStore, listBots, getBot, saveBot, vault, worker, fetchImpl, send, readBody, requireJson,
}: {
  settingsStore: { settingsPath: string; getSettings: () => Promise<Record<string, unknown>>; settingsOrDefaults: () => Promise<Record<string, unknown>> };
  listBots: () => Promise<Bot[]>;
  getBot: (slug: string) => Promise<Bot | null>;
  saveBot: (slug: string, patch: Record<string, unknown>) => Promise<Bot>;
  vault: RetainVault & { list: () => Promise<{ id: string; type?: string; title?: string; username?: string; hasPassword?: boolean; botCanRead?: boolean }[]> };
  worker: ExternalMemoryWorkerLink;
  fetchImpl?: typeof fetch;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();
  const safe = (handler: (ctx: RouteContext) => Promise<unknown>) => async (ctx: RouteContext) => {
    try { return send(ctx.res, 200, await handler(ctx), { "cache-control": "no-store" }); }
    catch (error) {
      const status = Number((error as { status?: number }).status) || 500;
      const message = status === 500 ? "Something went wrong with external memory." : String((error as Error).message);
      return send(ctx.res, status, { error: message }, { "cache-control": "no-store" });
    }
  };
  const object = async (req: IncomingMessage, limit = 16 * 1024) => {
    requireJson(req);
    const value = await readBody(req, limit);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw bad("Send a JSON object.");
    return value as Record<string, unknown>;
  };
  const currentSettings = async () => externalMemorySettings((await settingsStore.settingsOrDefaults()).externalMemory);
  // Only a Vault item marked "Bots can read" may be handed to a provider: a website password is not an API token.
  const credentials = async () => (await vault.list())
    .filter((item) => (item.type ?? "login") === "login" && item.hasPassword !== false && item.botCanRead === true)
    .slice(0, 200)
    .map((item) => ({ id: item.id, title: item.title || item.username || "Login" }));
  const botConfig = (bot: Bot): ExternalMemoryBotConfig => externalMemoryBotConfig((bot as Record<string, unknown>).externalMemory);
  const retainEndpointFor = (endpoint: string, slug: string) => retainEndpoint(endpoint, `bot:${slug}`);
  const tokenFor = async (credentialId: string | null) => {
    if (!credentialId) return null;
    try {
      const item = await vault.get(credentialId, { reveal: true });
      return typeof item?.password === "string" ? item.password : null;
    } catch { return null; }
  };

  router.get("/api/memory/external", safe(async ({ url }) => {
    const settings = await currentSettings();
    const bots = await listBots();
    const slug = url.searchParams.get("slug");
    const bot = slug ? bots.find((entry) => entry.slug === slug) ?? null : null;
    if (slug && !bot) throw bad("Bot not found", 404);
    const config = bot ? botConfig(bot) : {};
    return {
      settings,
      /** The endpoint keeps each Bot apart in its own path (`/mcp/{namespace}/`), so no argument is needed. */
      carriesNamespace: endpointCarriesNamespace(settings.endpoint),
      credentials: await credentials(),
      bot: bot ? {
        slug: bot.slug, name: bot.name, enabled: config.enabled === true, autoRetain: config.autoRetain !== false,
        namespace: botNamespace(bot.slug, config),
        /** False once the machine-wide destination changed since this Bot's owner confirmed it. */
        approved: config.approval === retainDestinationFingerprint(settings, botNamespace(bot.slug, config)),
      } : null,
      enabledBots: bots.filter((entry) => retainEnabled(botConfig(entry))).map((entry) => ({ slug: entry.slug, namespace: botNamespace(entry.slug, botConfig(entry)) })),
    };
  }));

  router.put("/api/memory/external", safe(async ({ req }) => {
    const body = await object(req);
    const parsed = externalMemorySettingsPatch(body.settings ?? body);
    if ("message" in parsed) throw bad(parsed.message);
    if (parsed.settings.credentialId) {
      const item = await vault.get(parsed.settings.credentialId, { reveal: true });
      if (!item) throw bad("That Vault login no longer exists. Pick another one.");
    }
    const previous = await currentSettings();
    // Any change to where text goes — including switching the provider off and back on — retires every
    // approval given before it, so nobody keeps sending to a destination they did not just see.
    const destinationChanged = retainDestinationKey(previous) !== retainDestinationKey(parsed.settings)
      || (previous.provider === "none") !== (parsed.settings.provider === "none");
    const settings = { ...parsed.settings, approvalEpoch: (previous.approvalEpoch ?? 0) + (destinationChanged ? 1 : 0) };
    await withFileLock(settingsStore.settingsPath, async () => {
      const current = await settingsStore.getSettings();
      await writeJson(settingsStore.settingsPath, { ...current, externalMemory: settings });
    });
    await worker.refresh();
    return { settings };
  }));

  router.post("/api/memory/external/preview", safe(async ({ req }) => {
    const body = await object(req);
    const settings = await currentSettings();
    if (settings.provider === "none") throw bad("Choose a provider first.", 409);
    const bot = await getBot(String(body.slug ?? ""));
    if (!bot) throw bad("Bot not found", 404);
    const config = botConfig(bot);
    const namespace = botNamespace(bot.slug, config);
    const preview = previewRetainCall({ settings, bot: { slug: bot.slug, name: bot.name }, namespace, hasCredential: Boolean(await tokenFor(settings.credentialId)) });
    if (!preview) throw bad("Choose a provider first.", 409);
    // The identifier names exactly this call: a confirmation quoting it later must still match.
    return { preview, confirmation: retainDestinationFingerprint(settings, namespace) };
  }));

  // Discovery reads the server named in the saved settings and nothing else: a Vault token is never
  // sent to a URL that came in with the request.
  router.get("/api/memory/external/tools", safe(async () => {
    const settings = await currentSettings();
    if (settings.provider !== "mcp" || !settings.endpoint) throw bad("Save an MCP server first.", 409);
    const token = await tokenFor(settings.credentialId);
    try {
      const tools = await listRetainTools({
        endpoint: retainEndpointFor(settings.endpoint, "bot"), headers: token ? { authorization: `Bearer ${token}` } : {},
        timeoutMs: settings.timeoutMs, fetchImpl: fetchImpl ?? pinnedFetch,
      });
      return { tools, suggestion: suggestRetainMapping(tools) };
    } catch (error) {
      // The server's own words are remote input: only our fixed message goes out.
      throw bad(error instanceof McpRetainError ? error.message : "Couldn't read the MCP server's tools.", 422);
    }
  }));

  router.put(/^\/api\/bots\/([^/]+)\/external-memory$/u, safe(async ({ req, match }) => {
    let slug: string;
    try { slug = decodeURIComponent(match![1]); } catch { throw bad("Invalid Bot."); }
    const body = await object(req);
    const bot = await getBot(slug);
    if (!bot) throw bad("Bot not found", 404);
    const existing = botConfig(bot);
    const enabled = body.enabled === true;
    if (body.autoRetain !== undefined && typeof body.autoRetain !== "boolean") throw bad("autoRetain must be true or false.");
    const namespaceInput = typeof body.namespace === "string" ? body.namespace.trim() : existing.namespace ?? "";
    if (namespaceInput && !RETAIN_NAMESPACE.test(namespaceInput)) throw bad("A namespace can use letters, numbers, and . : @ + - only.");
    const namespace = namespaceInput || `bot:${slug}`;
    if (!enabled) {
      // The typed namespace is kept even while retain is off, so the preview shows where turns would go.
      // Off carries no approval: turning it back on is a fresh decision about a destination.
      await saveBot(slug, { externalMemory: { enabled: false, autoRetain: existing.autoRetain !== false, namespace } });
      await worker.refresh();
      return { bot: { slug, enabled: false, autoRetain: existing.autoRetain !== false, namespace, approved: false } };
    }
    const settings = await currentSettings();
    if (settings.provider === "none") throw bad("Choose a provider first.", 409);
    // Turning retain on needs the preview behind it; editing the namespace of a Bot that already retains does not.
    if (existing.enabled !== true && body.confirm !== true) throw bad("Show the outgoing call first, then enable retain.", 409);
    if (settings.provider === "mcp" && !settings.namespaceArgument && !endpointCarriesNamespace(settings.endpoint)) {
      const other = (await listBots()).find((entry) => entry.slug !== slug && retainEnabled(botConfig(entry)));
      if (other) throw bad(`${other.name} already retains with this server, and no namespace argument is set: two Bots would share one namespace.`, 409);
    }
    const bots = await listBots();
    const conflict = namespaceConflict(bots.map((entry) => ({ slug: entry.slug, externalMemory: botConfig(entry) })), slug, namespace);
    if (conflict) throw bad(`Another Bot already writes to ${namespace}. Give this Bot its own namespace.`, 409);
    const fingerprint = retainDestinationFingerprint(settings, namespace);
    if (body.confirm === true && body.confirmation !== fingerprint) {
      throw bad("The destination changed since that preview. Preview the call again before confirming.", 409);
    }
    // Confirm covers the destination the preview showed. Without it, a namespace edit keeps the Bot
    // on, but drops an approval that no longer matches, so it waits instead of writing somewhere new.
    const approval = body.confirm === true ? fingerprint : existing.approval === fingerprint ? existing.approval : undefined;
    // The cutoff is persisted before the approval is published: if the write fails, the Bot must not be
    // able to pick up a turn from before it opted in. Its timestamp travels with the approval, so it
    // survives an older copy of the worker's own state file being restored.
    let approvedAt = existing.approvedAt;
    if (approval && (!retainEnabled(existing) || existing.approval !== approval)) approvedAt = await worker.recordEnabled(slug);
    const next: ExternalMemoryBotConfig = {
      enabled: true, autoRetain: body.autoRetain !== false, namespace,
      ...(approval ? { approval } : {}), ...(approvedAt ? { approvedAt } : {}),
    };
    await saveBot(slug, { externalMemory: next });
    await worker.refresh();
    return { bot: { slug, enabled: true, autoRetain: next.autoRetain, namespace, approved: approval === fingerprint } };
  }));

  return { handle: router.handle };
}
