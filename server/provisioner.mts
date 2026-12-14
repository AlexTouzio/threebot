// Keeps T3 in step with the Bot folders, without a browser open:
// - a Bot folder with no projectId (for example a helper Bot another Bot just made)
//   gets a T3 project and a main thread, and its brief is delivered as its first message;
// - the T3 project title and favicon follow the profile in bot.json, except for a Bot made from an
//   existing project, whose project stays as the user named it.
import { randomUUID } from "node:crypto";
import { isT3Timeout, T3Client } from "./t3rpc.mts";
import { createThrottledLog, isTransientT3Error } from "./t3-transient.mts";
import { syncBotProject } from "./bot-avatar.mts";
import { pickReadyModel, type T3ProviderSummary } from "./t3-setup.mts";
import type { Bot, BotPatch } from "./main-bot.mts";

/** A project as T3's /api/projects lists it; only the fields used here. */
type T3Project = { id: string; workspaceRoot?: string; defaultModelSelection?: unknown; [key: string]: unknown };
/** The global settings the provisioner reads. */
type ProvisionerSettings = { defaultModel?: unknown; autoReview?: boolean };

const DEFAULT_MODEL = { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "medium" }] };

/** Pick a ready model from T3 when neither the Bot nor Threebot's settings name one yet. */
async function resolveFallbackModel(c: T3Client): Promise<unknown> {
  try {
    const cfg = await c.call("server.getConfig", {}) as { providers?: T3ProviderSummary[] } | null;
    return pickReadyModel(cfg?.providers) ?? DEFAULT_MODEL;
  } catch (error) {
    if (isT3Timeout(error)) throw error;
    return DEFAULT_MODEL;
  }
}

export type SeedDeps = {
  writeInstructions?: (bot: Bot, text: string) => Promise<unknown>;
  saveBot: (slug: string, patch: BotPatch) => Promise<unknown>;
  log?: (message: string) => void;
  error?: (message: string) => void;
};

/**
 * A main-thread launch reserved in bot.json before it is sent, so a retry reuses its IDs.
 * goneSince: when T3 first said, after a failed launch, that the thread was not there.
 */
type MainOperation = { projectId: string; threadId: string; commandId: string; goneSince?: number };
/** A first-brief dispatch reserved in bot.json before it is sent, so a retry reuses its ID. */
type BriefOperation = { threadId: string; text: string; commandId: string };

const isString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const mainOperation = (value: unknown): MainOperation | null => {
  const op = value as Partial<MainOperation> | null;
  return op && typeof op === "object" && isString(op.projectId) && isString(op.threadId) && isString(op.commandId) ? op as MainOperation : null;
};
const briefOperation = (value: unknown): BriefOperation | null => {
  const op = value as Partial<BriefOperation> | null;
  return op && typeof op === "object" && isString(op.threadId) && isString(op.text) && isString(op.commandId) ? op as BriefOperation : null;
};
// T3 keeps a refusal against its command ID and replays it for every retry. Only that replay, or an ID reused on another
// thread, proves the saved ID can never work; any other T3 error can follow a commit, so the ID is kept (T3 replays the result).
// Both checks read the error class names (`name` or `_tag`) T3 keeps in the wire cause, never its message text.
const causeHas = (error: unknown, names: string[]) => {
  const seen = new Set<unknown>();
  const has = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    const { name, _tag } = value as { name?: unknown; _tag?: unknown };
    return names.includes(name as string) || names.includes(_tag as string) || Object.values(value).some(has);
  };
  return has((error as { cause?: unknown })?.cause);
};
const refused = (error: unknown) => causeHas(error, ["OrchestratorCommandPreviouslyRejectedError", "OrchestratorCommandIdConflictError"]);
// T3 answers this for a thread that was never created and for one that was deleted (it hides deleted threads).
const threadNotFound = (error: unknown) => causeHas(error, ["ProjectionStoreThreadNotFoundError"]);

/**
 * How long T3 must keep saying a reserved thread is not there before its launch is given up. A launch
 * still running in T3 (say, after a dropped socket) shows its thread within seconds; a deleted one never does.
 */
export const MAIN_GONE_AFTER_MS = 60_000;

/**
 * How long the provisioner waits for any one T3 call. Generous, so a slow but healthy launch is not cut off;
 * bounded, so one call T3 never answers cannot stall every later tick and the Bot creation that awaits one.
 * See https://github.com/swk-tools/threebot/issues/164.
 */
export const T3_CALL_TIMEOUT_MS = 30_000;

/** The first message a Bot's brief becomes, or null when it has none. */
function briefText(bot: Bot): string | null {
  const brief = isString(bot.pendingBrief) ? bot.pendingBrief : isString(bot.brief) ? bot.brief : null;
  if (!brief) return null;
  return (bot.createdBy ? `From ${bot.createdBy}: ` : "") + brief;
}

/** The reserved dispatch for this text on this thread, or a new one: a command ID only means "done" for the thread it ran on. */
function briefFor(bot: Bot, threadId: string, text: string): BriefOperation {
  const pending = briefOperation(bot.provisioningBrief);
  return pending?.text === text && pending.threadId === threadId ? pending : { threadId, text, commandId: randomUUID() };
}

/** A Bot with a main thread still owes its brief while one is pending, or while a reserved dispatch is unconfirmed. */
export const owesBrief = (bot: Bot) => isString(bot.pendingBrief) || (isString(bot.brief) && briefOperation(bot.provisioningBrief) !== null);

/**
 * After a launch fails with an error that can follow a commit, decides whether its saved IDs can still work.
 * A thread T3 can read keeps them (T3 replays the launch). A thread T3 keeps reporting as not there, a minute
 * apart, was deleted or never launched; nothing will ever replay those IDs, so the next tick reserves new ones.
 * See https://github.com/swk-tools/threebot/issues/162.
 */
async function checkMainThread(c: T3Client, bot: Bot, operation: MainOperation, saveBot: SeedDeps["saveBot"], clock: () => number) {
  try {
    await c.call("orchestration.getThreadProjection", { threadId: operation.threadId });
  } catch (error) {
    // T3 stopped answering: let the tick end and reconnect rather than move on to the next Bot.
    if (isT3Timeout(error)) throw error;
    if (!threadNotFound(error)) return;
    const now = clock();
    if (!Number.isFinite(operation.goneSince)) {
      await saveBot(bot.slug, { provisioningMain: { ...operation, goneSince: now } });
    } else if (now - operation.goneSince! >= MAIN_GONE_AFTER_MS) {
      await saveBot(bot.slug, { provisioningMain: null });
      console.error(`[provisioner] ${bot.slug}: its main thread ${operation.threadId} is gone from T3 (deleted, or never launched); launching a new one`);
    }
    return;
  }
  if (operation.goneSince !== undefined) {
    const { goneSince: _, ...live } = operation;
    await saveBot(bot.slug, { provisioningMain: live });
  }
}

export async function launchMain(c: T3Client, bot: Bot, settings: ProvisionerSettings, model: unknown, saveBot: SeedDeps["saveBot"], clock: () => number = Date.now) {
  const reserved = mainOperation(bot.provisioningMain);
  const pending = reserved?.projectId === bot.projectId ? reserved : null;
  const operation = pending ?? { projectId: bot.projectId!, threadId: randomUUID(), commandId: randomUUID() };
  if (!pending) await saveBot(bot.slug, { provisioningMain: operation });
  const { threadId, commandId } = operation;
  try {
    await c.call("orchestration.launchThread", {
      commandId,
      threadId,
      projectId: bot.projectId,
      title: bot.name,
      modelSelection: model ?? settings.defaultModel ?? DEFAULT_MODEL,
      runtimeMode: settings.autoReview === false ? "full-access" : "auto",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
    });
  } catch (error) {
    // Nothing was launched under these IDs; the next tick reserves new ones.
    if (refused(error)) await saveBot(bot.slug, { provisioningMain: null });
    // A timeout keeps the IDs, so the next tick replays the launch T3 may have run; asking about the thread
    // on a socket that just stopped answering would only wait out another timeout.
    else if (!isT3Timeout(error)) await checkMainThread(c, bot, operation, saveBot, clock).catch((checkError) => { if (isT3Timeout(checkError)) throw checkError; });
    throw error;
  }
  // Reserve the brief in the same write that records the thread, so it is never left unowed.
  const text = briefText(bot);
  const brief = text ? briefFor(bot, threadId, text) : null;
  await saveBot(bot.slug, { mainThreadId: threadId, provisioningMain: null, model: null, ...(brief ? { provisioningBrief: brief } : {}) });
  console.log(`[provisioner] started main thread for ${bot.slug}`);
  if (brief) await deliverBrief(c, { ...bot, mainThreadId: threadId, provisioningBrief: brief }, saveBot);
}

export async function deliverBrief(c: T3Client, bot: Bot, saveBot: SeedDeps["saveBot"]) {
  const text = briefText(bot);
  if (!text || !isString(bot.mainThreadId)) return;
  const operation = briefFor(bot, bot.mainThreadId, text);
  if (operation !== bot.provisioningBrief) await saveBot(bot.slug, { provisioningBrief: operation });
  try {
    await c.dispatch({
      commandId: operation.commandId,
      type: "message.dispatch",
      threadId: bot.mainThreadId,
      messageId: operation.commandId,
      text,
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      dispatchMode: { type: "queue_after_active" },
    });
  } catch (error) {
    // Still owed: the next tick sends it under a new ID.
    if (refused(error)) await saveBot(bot.slug, { provisioningBrief: { ...operation, commandId: randomUUID() } });
    throw error;
  }
  await saveBot(bot.slug, { brief: null, pendingBrief: null, provisioningBrief: null });
}

/**
 * Writes the standing instructions a helper Bot brought in its bot.json, before T3 starts it.
 * A permanent 400 drops the field and lets the Bot start without them. Anything else is
 * "retry": the caller holds the Bot back this tick, so its first session never misses them.
 */
export async function seedInstructions(bot: Bot, { writeInstructions, saveBot, log = console.log, error = console.error }: SeedDeps): Promise<"none" | "written" | "dropped" | "retry"> {
  const text = typeof bot.instructions === "string" ? bot.instructions : "";
  if (!text.trim() || !writeInstructions) return "none";
  try {
    await writeInstructions(bot, text);
  } catch (cause) {
    error(`[provisioner] ${bot.slug}: could not write its instructions: ${(cause as Error).message ?? cause}`);
    if ((cause as { status?: number }).status === 400) {
      await saveBot(bot.slug, { instructions: null }).catch((clearError) => error(`[provisioner] ${bot.slug}: could not drop its invalid instruction seed: ${(clearError as Error).message ?? clearError}`));
      error(`[provisioner] ${bot.slug}: dropped an invalid instruction seed`);
      return "dropped";
    }
    return "retry";
  }
  await saveBot(bot.slug, { instructions: null }).catch((cause) => error(`[provisioner] ${bot.slug}: could not clear its instruction seed: ${(cause as Error).message ?? cause}`));
  log(`[provisioner] wrote instructions for ${bot.slug}`);
  return "written";
}

export function startProvisioner({ t3Url, token, listBots, saveBot, getSettings, writeInstructions, beforeRequest, localEnvironmentId, intervalMs = 5000, callTimeoutMs = T3_CALL_TIMEOUT_MS, maxBackoffMs = 30_000, log = (line: string) => console.error(line), now = () => Date.now(), createClient }: {
  t3Url: string; token: string; beforeRequest?: () => Promise<unknown>; listBots: () => Promise<Bot[]>; saveBot: (slug: string, patch: BotPatch) => Promise<unknown>;
  getSettings: () => Promise<ProvisionerSettings>; intervalMs?: number; callTimeoutMs?: number;
  /** While T3 is unreachable, ticks are skipped for up to this long (doubling from `intervalMs`). */
  maxBackoffMs?: number;
  /** Where unreachable-T3 errors go, at most once a minute (default console.error). */
  log?: (line: string) => void;
  now?: () => number;
  /** For tests: the T3 client to use instead of a real one. */
  createClient?: () => T3Client;
  /** Writes a Bot's standing instructions into its AGENTS.md; absent in tests that don't need files. */
  writeInstructions?: (bot: Bot, text: string) => Promise<unknown>;
  /** Local T3's environmentId so Bots active on another machine are never clobbered by this host's provisioner. */
  localEnvironmentId?: () => Promise<string | null | undefined>;
}) {
  let client: T3Client | null = null;
  let inFlight: Promise<void> | null = null;
  /** T3 restarts: the first unreachable tick is logged, repeats at most once a minute, and ticks back off. */
  const quiet = createThrottledLog(log, { now });
  let unreachable = 0;
  let resumeAt = 0;

  async function connect() {
    if (client) return client;
    const c = createClient ? createClient() : new T3Client({ baseUrl: t3Url, token, clientLabel: "bot-gateway", beforeRequest, timeoutMs: callTimeoutMs });
    try {
      await c.connect();
    } catch (error) {
      // A half-opened socket must not linger until its own timeout.
      try { c.close(); } catch {}
      throw error;
    }
    c.ws.addEventListener("close", () => {
      if (client === c) client = null;
    });
    client = c;
    return c;
  }

  async function tick() {
    try {
      const bots = await listBots();
      const c = await connect();
      const { projects } = await c.http("/api/projects");
      // T3 answers: whatever happens later in this tick, it is reachable again.
      if (unreachable) quiet.recover("t3", `[provisioner] T3 reachable again after ${unreachable} failed tick${unreachable === 1 ? "" : "s"}`);
      unreachable = 0;
      resumeAt = 0;
      const byId = new Map<string, T3Project>(projects.map((p: T3Project) => [p.id, p]));
      const settings = await getSettings();
      const localId = localEnvironmentId ? await localEnvironmentId().catch(() => null) : null;
      let fallbackModel: unknown = undefined;
      const fallbackModelFor = async () => {
        if (fallbackModel === undefined) fallbackModel = await resolveFallbackModel(c);
        return fallbackModel;
      };
      for (const bot of bots) {
        // A Bot whose active machine is another host (synced from a peer or moved via ThreadHandoff)
        // is owned by that host's T3: never recreate or overwrite its project/thread here.
        const activeEnv = bot.activeEnvironmentId ?? bot.environmentId;
        if (activeEnv && activeEnv !== "local" && activeEnv !== localId) continue;
        // One bad Bot (a malformed seed, an unavailable project) must not starve the rest of the roster.
        try {
          // Seed the standing role before either path can launch a session.
          if (typeof bot.instructions === "string" && bot.instructions.trim() && await seedInstructions(bot, { writeInstructions, saveBot }) === "retry") continue;
          if (!bot.projectId || !byId.has(bot.projectId)) {
            await provision(c, bot, settings, byId, fallbackModelFor);
          } else {
            const p = byId.get(bot.projectId)!;
            // A project the Bot was made from keeps its own title and icon.
            if (!bot.adopted) await syncBotProject(c, bot, p);
            if (!bot.mainThreadId) {
              const chosenModel = p.defaultModelSelection ?? settings.defaultModel ?? await fallbackModelFor();
              await launchMain(c, bot, settings, chosenModel, saveBot);
            } else if (owesBrief(bot)) await deliverBrief(c, bot, saveBot);
          }
        } catch (error) {
          // A T3 that stopped answering (or went away mid-tick, a restart) would make every later Bot wait out its
          // own timeout or fail the same way: end the tick and reconnect.
          if (isT3Timeout(error) || isTransientT3Error(error)) throw error;
          console.error(`[provisioner] ${bot.slug}:`, (error as Error).message ?? error);
        }
      }
    } catch (err) {
      if (isTransientT3Error(err)) {
        unreachable += 1;
        resumeAt = now() + Math.min(maxBackoffMs, intervalMs * 2 ** (unreachable - 1));
        quiet.warn("t3", `[provisioner] T3 unreachable: ${(err as Error).message ?? err}`);
      } else {
        console.error("[provisioner]", (err as Error).message ?? err);
      }
      try { client?.close(); } catch {}
      client = null;
    }
  }

  async function provision(c: T3Client, bot: Bot, settings: ProvisionerSettings, byId: Map<string, T3Project>, fallbackModelFor: () => Promise<unknown>) {
    const existing = [...byId.values()].find((p) => p.workspaceRoot === bot.workspaceRoot);
    const model = bot.model ?? settings.defaultModel ?? await fallbackModelFor();
    let projectId = existing?.id;
    if (!projectId) {
      projectId = randomUUID();
      await c.call("projects.mutate", {
        type: "project.create",
        commandId: randomUUID(),
        projectId,
        title: bot.name,
        workspaceRoot: bot.workspaceRoot,
        createWorkspaceRootIfMissing: true,
        defaultModelSelection: model,
      });
      console.log(`[provisioner] created project for ${bot.slug}`);
    }
    await saveBot(bot.slug, { projectId });
    if (!bot.adopted) await syncBotProject(c, bot, { ...existing, id: projectId });
    if (!bot.mainThreadId || (bot.projectId && !byId.has(bot.projectId))) {
      await launchMain(c, { ...bot, projectId }, settings, model, saveBot);
    } else if (owesBrief(bot)) {
      await deliverBrief(c, { ...bot, projectId }, saveBot);
    }
  }

  function runTick(force = false) {
    if (inFlight) return inFlight;
    if (!force && now() < resumeAt) return Promise.resolve();
    const p = tick().finally(() => {
      if (inFlight === p) inFlight = null;
    });
    inFlight = p;
    return p;
  }
  const runNow = async () => {
    if (inFlight) await inFlight;
    await runTick(true);
  };
  const timer = setInterval(() => { void runTick(); }, intervalMs);
  void runTick();
  /** One timer tick, as the interval runs it: skipped while backing off from an unreachable T3. */
  const poll = () => runTick();
  return { stop: () => { clearInterval(timer); client?.close(); client = null; }, runNow, poll };
}
