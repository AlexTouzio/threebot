// Gateway background monitors (botMap, usagePass, watchdog, telemetry) and built-in Bot MCP
// services (Vault, Projects, Routine Progress, Memory Search, Offline Docs, Executor Proxy).
import path from "node:path";
import { botThreads } from "./auto-update.mts";
import type { createBotEnvironments } from "./bot-environments.mts";
import { createBotMap, readBotMapThread } from "./bot-map.mts";
import type { BotWorkspace } from "./bot-workspace.mts";
import type { AuditInput } from "./db.mts";
import { createDocsExtraTools } from "./docs-mcp.mts";
import { createDocsRegistry } from "./docs-registry.mts";
import type { EnvironmentPool } from "./environment-pool.mts";
import type { ExecutorConfiguration } from "./executor-config.mts";
import type { McpTokenBroker } from "./mcp-token-broker.mts";
import { createMemorySearchTools, MEMORY_SEARCH_TOOLS } from "./memory-search-mcp.mts";
import type { createProjects } from "./projects.mts";
import { createProjectTools, PROJECT_TOOLS } from "./projects-mcp.mts";
import type { RoomsStore } from "./rooms.mts";
import { createRoutineProgressTools, ROUTINE_PROGRESS_TOOLS } from "./routine-progress-mcp.mts";
import { createExecutorProxyRoutes } from "./routes/executor-proxy.mts";
import type { SettingsStore } from "./routes/settings.mts";
import type { T3Client } from "./t3rpc.mts";
import { aggregateTurnUsage, createTelemetry, detectInstallType, MIN_T3_FOR_TOKENS, versionAtLeast, type PayloadInput } from "./telemetry.mts";
import { withTimeout } from "./timeout.mts";
import { createUsagePass, usageBotRoster } from "./usage-pass.mts";
import type { createVault } from "./vault.mts";
import { createBotTools, type ExtraTools } from "./vault-mcp.mts";
import { detectStuckThread, type WatchdogSignal } from "./watchdog.mts";

function combineExtras(...sources: (ExtraTools | null)[]): ExtraTools | null {
  const list = sources.filter((source): source is ExtraTools => Boolean(source));
  if (list.length === 0) return null;
  return {
    tools: list.flatMap((source) => source.tools),
    instructions: list.map((source) => source.instructions).filter(Boolean).join(" "),
    call(name, args, context) {
      const source = list.find((candidate) => candidate.tools.some((tool) => tool.name === name));
      if (!source) throw new Error(`Unknown tool ${name}`);
      return source.call(name, args, context);
    },
  };
}

export function createGatewayMcpServices({
  appDir,
  appUrl,
  version,
  t3SecretsDir,
  vaultKeyFile,
  vault,
  projects,
  settingsStore,
  botWorkspace,
  executorConfig,
  mcpTokenBroker,
  listServerTabs,
  typeIntoTab,
  feedbackTools = null,
  draftTools = null,
  recordAudit,
}: {
  appDir: string;
  appUrl: string;
  version: string;
  t3SecretsDir: string;
  vaultKeyFile: string;
  vault: ReturnType<typeof createVault>;
  projects: ReturnType<typeof createProjects>;
  settingsStore: SettingsStore;
  botWorkspace: BotWorkspace;
  executorConfig: ExecutorConfiguration;
  mcpTokenBroker: McpTokenBroker;
  listServerTabs: Parameters<typeof createBotTools>[0]["listTabs"];
  typeIntoTab: Parameters<typeof createBotTools>[0]["typeIntoTab"];
  feedbackTools?: ExtraTools | null;
  draftTools?: ExtraTools | null;
  recordAudit: (entry: AuditInput) => void;
}) {
  const docsRegistry = createDocsRegistry();
  const docsTools = createDocsExtraTools({ registry: docsRegistry, version, log: (line) => console.log(line) });

  const projectTools: ExtraTools = {
    tools: PROJECT_TOOLS,
    call: createProjectTools({ projects, appUrl, log: (line) => console.log(line) }),
    instructions: "Also the user's Projects board (projects_* tools): their projects, to-dos, machines, what runs where, repos and links, shown live on their Projects page.",
  };
  const routineProgressTools: ExtraTools = {
    tools: ROUTINE_PROGRESS_TOOLS,
    call: createRoutineProgressTools({ log: (line) => console.log(line) }),
    instructions: "Also one progress note per routine you run (routine_progress_* tools), kept in your own folder: where a routine's work stands between fresh runs.",
  };
  const memorySearchTools: ExtraTools = {
    tools: MEMORY_SEARCH_TOOLS,
    call: createMemorySearchTools({ sharedFile: path.join(appDir, "shared-memory.md"), log: (line) => console.log(line) }),
    instructions: "Also a read-only search over your own saved memory (memory_search): MEMORY.md, your notes, your log and the shared memory file, as matching blocks with their file and line numbers.",
  };

  const botTools = createBotTools({
    vault,
    async findBotByThread(threadId: string) {
      return (await botWorkspace.listBots()).find((b) => b.mainThreadId === threadId) ?? null;
    },
    listTabs: listServerTabs,
    typeIntoTab,
    secretsDir: t3SecretsDir,
    tokenDir: path.join(path.dirname(vaultKeyFile), "bot-secrets"),
    log: (line) => {
      console.log(line);
      const m = /^(\S+):\s+(\S+)\s*(.*)$/.exec(line);
      recordAudit({ botSlug: m?.[1] ?? null, action: m?.[2] ?? "mcp.tool", target: m?.[3] || null, status: "ok" });
    },
    extra: async () => combineExtras(
      (await settingsStore.projectsOn()) ? projectTools : null,
      routineProgressTools,
      memorySearchTools,
      docsTools,
      draftTools,
      (await settingsStore.settingsOrDefaults()).githubFeedback !== "off" ? feedbackTools : null,
    ),
  });

  const executorProxyRoutes = createExecutorProxyRoutes({
    getProfile: () => executorConfig.profile,
    verifyToken: async (raw) => {
      const brokered = mcpTokenBroker.verify(raw);
      if (brokered) return { botSlug: brokered.botSlug, runId: brokered.runId };
      const resolved = await botWorkspace.resolveMcpAuth(raw);
      return resolved?.botSlug ? { botSlug: resolved.botSlug, runId: null } : null;
    },
    getBotApproval: async (botSlug) =>
      (await botWorkspace.policyStore.get(botSlug))?.executorApproval ?? (await botWorkspace.getBot(botSlug))?.executorApproval,
    onProxyCall: (event) => {
      recordAudit({
        botSlug: event.botSlug,
        action: "mcp.executor.proxy",
        target: event.backend,
        status: event.status < 400 ? "ok" : "error",
        details: { method: event.method, status: event.status, durationMs: event.durationMs, elicitationMode: event.elicitationMode },
      });
    },
  });

  return { docsRegistry, botTools, executorProxyRoutes };
}

export function createGatewayMonitors({
  appDir,
  version,
  remoteOnly,
  hasLocalToken,
  t3rpc,
  environmentPool,
  botWorkspace,
  rooms,
  settingsStore,
  botsByEnvironment,
  shellThreads,
  usageRoutines,
  autoUpdateStatus,
}: {
  appDir: string;
  version: string;
  remoteOnly: boolean;
  hasLocalToken: () => boolean;
  t3rpc: () => Promise<T3Client>;
  environmentPool: EnvironmentPool;
  botWorkspace: BotWorkspace;
  rooms: RoomsStore;
  settingsStore: SettingsStore;
  botsByEnvironment: ReturnType<typeof createBotEnvironments>["botsByEnvironment"];
  shellThreads: ReturnType<typeof createBotEnvironments>["shellThreads"];
  usageRoutines: ReturnType<typeof createBotEnvironments>["usageRoutines"];
  autoUpdateStatus: () => Promise<{ auto: boolean }>;
}) {
  const botMapReplay = new WeakMap<T3Client, Promise<boolean>>();
  const botMap = createBotMap({
    file: path.join(appDir, "bot-map.json"),
    bots: botWorkspace.rosterBots,
    threads: () => shellThreads(false),
    readThread: async (threadId, afterSequence) => {
      const client = await withTimeout(t3rpc(), 10_000, "T3 timed out");
      if (afterSequence !== undefined) {
        let supported = botMapReplay.get(client);
        if (!supported) {
          supported = withTimeout(client.call("server.getConfig", {}, 10_000), 10_000, "T3 config timed out")
            .then((config) => config?.threadResumeCompletionMarker === true)
            .catch((error) => { botMapReplay.delete(client); throw error; });
          botMapReplay.set(client, supported);
        }
        if (!await supported) afterSequence = undefined;
      }
      return readBotMapThread(client, threadId, afterSequence);
    },
    log: (message, error) => console.warn(message, error instanceof Error ? error.message : error),
  });

  const usagePass = createUsagePass({
    file: path.join(appDir, "usage", "ledger.json"),
    botsByEnvironment,
    shellThreads,
    usageRoutines,
    rooms,
    timeZone: async () => (await settingsStore.settingsOrDefaults()).timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone,
    projection: (env, threadId) => environmentPool.observeThreadProjection(env, threadId),
  });

  const watchdogNotices = new Map<string, WatchdogSignal>();
  let watchdogScanning = false;
  async function scanWatchdog() {
    if (watchdogScanning || remoteOnly || !hasLocalToken()) return;
    watchdogScanning = true;
    try {
      const threads = await shellThreads(false);
      const active = threads.filter((thread) =>
        !thread.archivedAt && (thread.pendingRuntimeRequest || ["running", "waiting", "starting", "preparing"].includes(thread.activityRunStatus ?? thread.status)),
      );
      const ids = new Set(active.map((thread) => thread.id));
      for (const id of watchdogNotices.keys()) if (!ids.has(id)) watchdogNotices.delete(id);
      for (const thread of active) {
        try {
          const projection = await environmentPool.observeThreadProjection("local", thread.id);
          const notice = detectStuckThread(projection as Parameters<typeof detectStuckThread>[0]);
          if (notice) watchdogNotices.set(thread.id, notice); else watchdogNotices.delete(thread.id);
        } catch { watchdogNotices.delete(thread.id); }
      }
    } catch { watchdogNotices.clear(); } finally { watchdogScanning = false; }
  }

  const telemetry = createTelemetry({
    file: path.join(appDir, "telemetry.json"),
    log: (line) => console.log(line),
    collect: async ({ since, until }): Promise<PayloadInput> => {
      const [settings, bots, auto] = await Promise.all([settingsStore.settingsOrDefaults(), botWorkspace.listBots(), autoUpdateStatus()]);
      const projectIds = new Set<string | null | undefined>(bots.map((bot) => bot.projectId).filter(Boolean));
      const mainThreads = new Set<string | null | undefined>(bots.map((bot) => bot.mainThreadId).filter(Boolean));
      const quietly = <T,>(promise: Promise<T>): Promise<T | null> => promise.catch(() => null);
      const [config, tasks, threads] = await Promise.all([
        quietly(withTimeout(t3rpc(), 10000, "T3 timed out").then((client) => withTimeout(client.call("server.getConfig", {}), 15000, "T3 timed out"))),
        quietly(usageRoutines()),
        quietly(shellThreads(false)),
      ]);
      const t3code = typeof config?.environment?.serverVersion === "string" ? config.environment.serverVersion : null;
      const routines = tasks?.filter((task) => projectIds.has(task.projectId) || mainThreads.has(task.threadId)) ?? null;
      let tokens: PayloadInput["tokens"] = null;
      if (threads) {
        const recent = threads.filter((thread) => (Date.parse(thread.updatedAt ?? "") || until) > since);
        const projections: unknown[] = [];
        const deadline = Date.now() + 60_000;
        for (const thread of botThreads(recent, await usageBotRoster(bots, tasks, rooms)).slice(0, 200)) {
          if (Date.now() > deadline) break;
          const projection = await quietly(environmentPool.observeThreadProjection("local", thread.id));
          if (projection) projections.push(projection);
        }
        const usage = aggregateTurnUsage(projections as Parameters<typeof aggregateTurnUsage>[0], { since, until });
        if (usage.seen || versionAtLeast(t3code, MIN_T3_FOR_TOKENS)) tokens = usage.models;
      }
      return {
        installId: (await telemetry.status()).installId,
        threebot: version,
        t3code,
        node: process.versions.node,
        os: process.platform,
        arch: process.arch,
        installType: detectInstallType(),
        bots: bots.length,
        routines: routines?.length ?? null,
        features: { projects: settings.beta.projects, autoUpdate: auto.auto, freshSessionRoutines: routines?.some((task) => task.threadMode === "fresh_session") ?? false },
        tokens,
      };
    },
  });

  let timers: ReturnType<typeof setTimeout>[] = [];
  function startTimers() {
    if (timers.length) return;
    timers = [
      setTimeout(() => void usagePass.refresh(), 30_000),
      setInterval(() => void usagePass.refresh(), 15 * 60_000),
      setTimeout(() => void scanWatchdog(), 5_000),
      setInterval(() => void scanWatchdog(), 60_000),
    ];
    for (const timer of timers) timer.unref();
  }
  function stopTimers() {
    for (const timer of timers) clearTimeout(timer);
    timers = [];
  }

  return { botMap, usagePass, watchdogNotices, scanWatchdog, telemetry, startTimers, stopTimers };
}
