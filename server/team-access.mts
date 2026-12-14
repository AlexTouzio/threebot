// Team mode access rules: who is asking (an Actor), what they may see (a View), and the decisions for
// HTTP routes and T3 RPC requests made by members.
//
// Admins (the owner and anyone promoted) are not filtered at all. Members are default-deny: only the
// routes and RPC tags listed here pass, and each one is checked against the Bots the member can see.
//
// "Private" is a boundary inside the app. Every Bot still runs as the same OS user, so a Bot told to read
// another Bot's folder can. Isolation from the Bots themselves needs one machine (or VM) per person.
import type { BotAccess, TeamRole, TeamStore } from "./team-store.mts";
import { OWNER_ID } from "./team-store.mts";

export type Actor = { id: string; name: string; role: TeamRole; owner: boolean };

export const OWNER_ACTOR: Actor = Object.freeze({ id: OWNER_ID, name: "Owner", role: "admin", owner: true });

export const isAdmin = (actor: Actor | null | undefined) => actor?.role === "admin";

/** The parts of a Bot the rules read. */
export type ViewBot = {
  slug: string;
  projectId?: string | null;
  mainThreadId?: string | null;
  ownedThreadIds?: string[] | null;
  workspaceRoot?: string | null;
  adopted?: boolean;
};

export type ThreadRef = { id: string; projectId?: string | null; lineage?: { rootThreadId?: string | null; parentThreadId?: string | null } | null };

/** What one actor may see right now. */
export interface View {
  readonly actor: Actor;
  readonly all: boolean;
  canSeeBot(slug: string): boolean;
  canManageBot(slug: string): boolean;
  canSeeProject(projectId: unknown): boolean;
  canManageProject(projectId: unknown): boolean;
  canSeeWorkspace(cwd: unknown): boolean;
  canSeeThread(thread: unknown): boolean;
  /** Threads this connection created before the shell stream reported them. */
  grantThread(threadId: string, projectId: string | null): void;
}

export interface ThreadLookup {
  get(threadId: string): ThreadRef | undefined;
}

const str = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

function normalizePath(value: string) {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

export function buildView({ actor, bots, access, threads, granted = new Map() }: {
  actor: Actor;
  bots: ViewBot[];
  access: Map<string, BotAccess> | ((slug: string) => BotAccess);
  threads: ThreadLookup;
  /** Per-connection threads created by this actor that T3 hasn't reported yet (threadId → projectId). */
  granted?: Map<string, string | null>;
}): View {
  if (isAdmin(actor)) {
    return {
      actor, all: true,
      canSeeBot: () => true, canManageBot: () => true, canSeeProject: () => true, canManageProject: () => true,
      canSeeWorkspace: () => true, canSeeThread: () => true, grantThread: () => {},
    };
  }
  const accessOf = (slug: string): BotAccess => typeof access === "function"
    ? access(slug)
    : access.get(slug) ?? { slug, ownerId: OWNER_ID, visibility: "shared" };
  const visible = new Set<string>();
  const managed = new Set<string>();
  for (const bot of bots) {
    const a = accessOf(bot.slug);
    if (a.ownerId === actor.id) { visible.add(bot.slug); managed.add(bot.slug); } else if (a.visibility === "shared") visible.add(bot.slug);
  }
  const projectOwner = new Map<string, string>();
  const rootOwner = new Map<string, string>();
  const workspaces = new Map<string, string>();
  for (const bot of bots) {
    if (bot.projectId) {
      // Adopted Bots share a T3 project with whatever else lives there: the project only counts for its threads
      // through the Bot's own roots, but listing/reading the project itself is the Bot's.
      if (!projectOwner.has(bot.projectId)) projectOwner.set(bot.projectId, bot.slug);
    }
    if (bot.mainThreadId) rootOwner.set(bot.mainThreadId, bot.slug);
    for (const id of bot.ownedThreadIds ?? []) rootOwner.set(id, bot.slug);
    if (bot.workspaceRoot) workspaces.set(normalizePath(bot.workspaceRoot), bot.slug);
  }
  const adoptedProjects = new Set(bots.filter((bot) => bot.adopted && bot.projectId).map((bot) => bot.projectId!));

  function threadOwner(thread: ThreadRef): string | undefined {
    const byRoot = rootOwner.get(thread.id) ?? rootOwner.get(thread.lineage?.rootThreadId ?? "") ?? rootOwner.get(thread.lineage?.parentThreadId ?? "");
    if (byRoot) return byRoot;
    const pid = thread.projectId ?? "";
    if (adoptedProjects.has(pid)) return undefined;
    return projectOwner.get(pid);
  }

  const view: View = {
    actor, all: false,
    canSeeBot: (slug) => visible.has(slug),
    canManageBot: (slug) => managed.has(slug),
    canSeeProject(projectId) {
      const pid = str(projectId);
      const slug = pid ? projectOwner.get(pid) : undefined;
      return Boolean(slug && visible.has(slug));
    },
    canManageProject(projectId) {
      const pid = str(projectId);
      const slug = pid ? projectOwner.get(pid) : undefined;
      return Boolean(slug && managed.has(slug));
    },
    canSeeWorkspace(cwd) {
      const dir = str(cwd);
      if (!dir) return false;
      const target = normalizePath(dir);
      for (const [root, slug] of workspaces) {
        if ((target === root || target.startsWith(root + "/")) && visible.has(slug)) return true;
      }
      return false;
    },
    canSeeThread(input) {
      if (typeof input === "string") {
        // A granted id only counts until T3 reports the thread: from then on its owner decides, so naming
        // someone else's existing thread as a "new" one gains nothing.
        const reported = threads.get(input);
        if (!reported) return granted.has(input);
        const slug = threadOwner(reported);
        return Boolean(slug && visible.has(slug));
      }
      // A thread object straight from T3 (a shell event) is fresher than the index.
      if (input && typeof input === "object" && typeof (input as ThreadRef).id === "string") {
        const slug = threadOwner(input as ThreadRef);
        return Boolean(slug && visible.has(slug));
      }
      return false;
    },
    grantThread(threadId, projectId) {
      if (threads.get(threadId)) return;
      if (granted.size > 5000) granted.clear();
      granted.set(threadId, projectId);
    },
  };
  return view;
}

// ---------- HTTP rules for members ----------

export type RestRule =
  | { kind: "allow" }
  | { kind: "deny" }
  | { kind: "list-bots" }
  | { kind: "create-bot" }
  | { kind: "bot"; slug: string; manage: boolean }
  | { kind: "bot-body"; manage: boolean }
  | { kind: "thread"; threadId: string }
  | { kind: "thread-body" }
  | { kind: "thread-previews" }
  | { kind: "events" }
  | { kind: "t3-http"; path: string };

const SLUG = "([a-z0-9][a-z0-9-]{0,62})";
const allowExact = new Map<string, Set<string>>([
  ["/api/config", new Set(["GET"])],
  ["/api/settings", new Set(["GET"])],
  ["/api/t3/features", new Set(["GET"])],
  ["/api/t3/usage-limits", new Set(["GET"])],
  ["/api/t3/speech-tuning", new Set(["GET"])],
  ["/api/voice/status", new Set(["GET"])],
  ["/api/voice/cloud", new Set(["GET"])],
  ["/api/voice/cloud/transcribe", new Set(["POST"])],
  ["/api/read-aloud", new Set(["POST"])],
  ["/api/site-icon", new Set(["GET"])],
  ["/api/push/key", new Set(["GET"])],
  ["/api/push/subscribe", new Set(["POST"])],
  ["/api/push/unsubscribe", new Set(["POST"])],
  ["/api/push/presence", new Set(["POST"])],
  ["/api/push/badge.png", new Set(["GET"])],
  ["/api/push/test", new Set(["POST"])],
  ["/api/bot-identities", new Set(["GET"])],
]);

/** What a member's request to `path` needs. Anything not listed is admin-only. */
export function memberRestRule(method: string, path: string, url: URL): RestRule {
  const m = method.toUpperCase();
  if (allowExact.get(path)?.has(m)) return { kind: "allow" };
  if (path === "/api/events" && m === "GET") return { kind: "events" };
  if (path === "/api/bots" && m === "GET") return { kind: "list-bots" };
  if (path === "/api/bots" && m === "POST") return { kind: "create-bot" };
  if ((path === "/api/memory" || path === "/api/instructions") && m === "GET") {
    return { kind: "bot", slug: url.searchParams.get("slug") ?? "", manage: false };
  }
  if ((path === "/api/memory" || path === "/api/instructions") && m === "PUT") return { kind: "bot-body", manage: true };
  let match: RegExpExecArray | null;
  if ((match = new RegExp(`^/api/bots/${SLUG}/(avatar(?:/[a-f0-9]{64})?\\.png|badge\\.png|budget)$`).exec(path)) && m === "GET") {
    return { kind: "bot", slug: match[1], manage: false };
  }
  if ((match = new RegExp(`^/api/bots/${SLUG}/memory/notes(?:/[^/]+)?$`).exec(path)) && m === "GET") {
    return { kind: "bot", slug: match[1], manage: false };
  }
  if ((match = new RegExp(`^/api/bots/${SLUG}$`).exec(path))) {
    if (m === "GET") return { kind: "bot", slug: match[1], manage: false };
    if (m === "PUT" || m === "DELETE") return { kind: "bot", slug: match[1], manage: true };
  }
  if (path === "/api/thread-meta" && m === "GET") return { kind: "thread", threadId: url.searchParams.get("thread") ?? "" };
  if ((path === "/api/thread-meta/reactions" || path === "/api/thread-meta/voice-calls") && m === "POST") return { kind: "thread-body" };
  if (path === "/api/thread-previews" && m === "POST") return { kind: "thread-previews" };
  if ((match = /^\/api\/t3\/threads\/([^/]+)\/(snooze|tags)$/.exec(path)) && (m === "POST" || m === "PUT")) {
    return { kind: "thread", threadId: decodeURIComponent(match[1]) };
  }
  if (path.startsWith("/t3/")) return { kind: "t3-http", path };
  return { kind: "deny" };
}

/** T3 HTTP paths (behind /t3/, this machine only) a member may use. The chat socket is filtered separately. */
export function memberT3HttpRule(method: string, t3Path: string): { allow: true } | { thread: string } | { allow: false } {
  const m = method.toUpperCase();
  const history = /^\/api\/orchestration\/threads\/([^/?]+)\/[a-z-]+$/.exec(t3Path);
  if (history && (m === "GET" || m === "HEAD")) {
    try { return { thread: decodeURIComponent(history[1]) }; } catch { return { allow: false }; }
  }
  if (m !== "GET" && m !== "HEAD") {
    // Attachment uploads go to a URL the RPC filter only issues for visible threads.
    return m === "PUT" && /^\/(api\/)?attachments\/uploads\/[A-Za-z0-9_-]{8,}/.test(t3Path) ? { allow: true } : { allow: false };
  }
  const ok = /^\/(\.well-known\/t3\/environment|api\/environment)$/.test(t3Path)
    || /^\/(api\/)?(assets|attachments)\/[A-Za-z0-9_.\-/%]+$/.test(t3Path)
    || t3Path === "/api/usage-limits";
  return ok ? { allow: true } : { allow: false };
}

// ---------- Response filters ----------

export function filterBotList<T extends { slug: string }>(bots: T[], view: View): T[] {
  return view.all ? bots : bots.filter((bot) => view.canSeeBot(bot.slug));
}

const SHELL_DROP = Symbol("drop");

/** One value of `orchestration.subscribeShell` (or a shell snapshot), without what the member can't see. */
export function filterShellValue(value: any, view: View): any {
  if (view.all || !value || typeof value !== "object") return value;
  if (value.kind === "snapshot" && value.snapshot && typeof value.snapshot === "object") {
    return { ...value, snapshot: filterShellSnapshot(value.snapshot, view) };
  }
  if (Array.isArray(value.projects) || Array.isArray(value.threads)) return filterShellSnapshot(value, view);
  if (typeof value.kind === "string") {
    if (value.thread && typeof value.thread === "object") return view.canSeeThread(value.thread) ? value : SHELL_DROP;
    if (value.project && typeof value.project === "object") return view.canSeeProject(value.project.id) ? value : SHELL_DROP;
    if (typeof value.threadId === "string" && !value.kind.endsWith(".removed")) return view.canSeeThread(value.threadId) ? value : SHELL_DROP;
    if (typeof value.projectId === "string" && !value.kind.endsWith(".removed")) return view.canSeeProject(value.projectId) ? value : SHELL_DROP;
    return value;
  }
  return value;
}

export function filterShellSnapshot(snapshot: any, view: View): any {
  if (view.all || !snapshot || typeof snapshot !== "object") return snapshot;
  const out = { ...snapshot };
  if (Array.isArray(snapshot.projects)) out.projects = snapshot.projects.filter((p: any) => view.canSeeProject(p?.id));
  if (Array.isArray(snapshot.threads)) out.threads = snapshot.threads.filter((t: any) => view.canSeeThread(t));
  return out;
}

export const isDropped = (value: unknown) => value === SHELL_DROP;

// ---------- RPC rules for members ----------

export type RpcFilter = "shell" | "thread-list" | "tasks" | "task-result";

export type RpcDecision =
  | { allow: true; filter?: RpcFilter; rewrite?: unknown; grant?: { threadId: string; projectId: string | null } }
  | { allow: false; reason: string };

// Server-wide reads with nothing per-Bot in them. Anything listing threads or machines is filtered or denied.
const allowAll = new Set([
  "server.getConfig", "subscribeServerConfig", "subscribeDeviceState", "server.setHtmlPreviewTheme",
]);

const threadScoped = new Set([
  "orchestration.subscribeThread", "orchestration.getThreadProjection", "orchestration.getTurnDiff",
  "orchestration.getThreadFamily", "orchestration.searchThread", "orchestration.forceStopThread",
  "threadHandoff.options", "threadHandoff.start", "threadHandoff.cancel", "peerLinks.subscribeThread",
  "preview.list", "preview.open", "preview.close", "secrets.answerRequest", "agentFeedback.answerRequest",
  "peerLinks.answerRequest",
]);

const workspaceScoped = new Set(["projects.listEntries", "projects.searchEntries", "projects.readFile"]);

const memberCommands = new Set([
  "message.dispatch", "thread.create", "thread.launch", "thread.stop", "thread.delete", "thread.archive",
  "thread.fork", "thread.visit", "thread.settle", "thread.group.set", "thread.tags.set", "thread.snooze.set",
  "subagent.stop", "queue.resume", "queued-run.cancel", "queued-run.start", "queued-run.edit",
  "queued-run.reorder", "queued-message.promote-to-steer", "checkpoint.rollback",
]);

const deny = (reason: string): RpcDecision => ({ allow: false, reason });

/** Prefixes a member's chat message with their name, so the Bot and teammates know who wrote it. */
export function attributeText(text: unknown, actor: Actor): unknown {
  if (typeof text !== "string" || actor.owner) return text;
  const tag = `[${actor.name}]`;
  return text.startsWith(tag) ? text : `${tag} ${text}`;
}

export function memberRpcDecision(tag: string, payload: any, view: View, opts: { knownTask?: (id: string) => boolean } = {}): RpcDecision {
  if (view.all) return { allow: true };
  const p = payload && typeof payload === "object" ? payload : {};
  if (allowAll.has(tag)) return { allow: true };
  if (tag === "orchestration.subscribeShell" || tag === "orchestration.getArchivedShellSnapshot") return { allow: true, filter: "shell" };
  if (tag === "orchestration.searchThreads" || tag === "orchestration.getOlderSettledThreads") return { allow: true, filter: "thread-list" };
  if (threadScoped.has(tag)) {
    return view.canSeeThread(str(p.threadId)) ? { allow: true } : deny("That conversation isn't shared with you.");
  }
  if (workspaceScoped.has(tag)) {
    return view.canSeeWorkspace(p.cwd) ? { allow: true } : deny("That Bot isn't shared with you.");
  }
  if (tag === "assets.createUrl" || tag === "attachments.createUploadUrl") {
    const resource = p.resource && typeof p.resource === "object" ? p.resource : p;
    if (str(resource.threadId)) return view.canSeeThread(resource.threadId) ? { allow: true } : deny("That conversation isn't shared with you.");
    if (str(resource.projectId)) return view.canSeeProject(resource.projectId) ? { allow: true } : deny("That Bot isn't shared with you.");
    if (str(resource.cwd)) return view.canSeeWorkspace(resource.cwd) ? { allow: true } : deny("That Bot isn't shared with you.");
    return deny("Members can only open files from their Bots.");
  }
  if (tag === "orchestration.launchThread") {
    if (!view.canSeeProject(p.projectId)) return deny("That Bot isn't shared with you.");
    const threadId = str(p.threadId);
    return { allow: true, ...(threadId ? { grant: { threadId, projectId: str(p.projectId) } } : {}) };
  }
  if (tag === "orchestration.dispatchCommand") return memberCommandDecision(p, view);
  if (tag === "projects.mutate") {
    if (p.type === "project.update" && view.canManageProject(p.projectId)) {
      // Members may rename or re-model Bots they own; archiving the project stays with admins.
      return "archived" in p ? deny("Only an admin can archive a Bot.") : { allow: true };
    }
    return deny("Only an admin can change projects.");
  }
  if (tag === "scheduledTasks.subscribe") return { allow: true, filter: "tasks" };
  if (tag === "scheduledTasks.upsert") {
    const id = str(p.id);
    if (id && !opts.knownTask?.(id)) return deny("That routine isn't shared with you.");
    const scopedOk = str(p.threadId) ? view.canSeeThread(p.threadId) : str(p.projectId) ? view.canSeeProject(p.projectId) : false;
    return scopedOk ? { allow: true, filter: "task-result" } : deny("Routines must belong to one of your Bots.");
  }
  if (tag.startsWith("scheduledTasks.")) {
    const id = str(p.id);
    return id && opts.knownTask?.(id) ? { allow: true } : deny("That routine isn't shared with you.");
  }
  return deny("Only an admin can do that.");
}

function memberCommandDecision(command: any, view: View): RpcDecision {
  const type = str(command.type);
  if (!type || !memberCommands.has(type)) return deny("Only an admin can do that.");
  if (type === "thread.create" || type === "thread.launch") {
    if (!view.canSeeProject(command.projectId)) return deny("That Bot isn't shared with you.");
    const threadId = str(command.threadId);
    return { allow: true, ...(threadId ? { grant: { threadId, projectId: str(command.projectId) } } : {}) };
  }
  if (type === "thread.fork") {
    // Forks (side chats) name their source and the new thread; the new one belongs to the same Bot.
    const source = str(command.sourceThreadId);
    const target = str(command.targetThreadId);
    if (!source || !target || !view.canSeeThread(source)) return deny("That conversation isn't shared with you.");
    return { allow: true, grant: { threadId: target, projectId: null } };
  }
  const threadId = str(command.threadId);
  if (!threadId || !view.canSeeThread(threadId)) return deny("That conversation isn't shared with you.");
  if (type === "message.dispatch") return { allow: true, rewrite: { ...command, text: attributeText(command.text, view.actor) } };
  return { allow: true };
}

/** Values of a `scheduledTasks.subscribe` chunk with only the routines of visible Bots. Reports their ids. */
export function filterTasksValue(value: any, view: View, seen: (id: string) => void): any {
  if (view.all || !value || typeof value !== "object" || !Array.isArray(value.tasks)) return value;
  const tasks = value.tasks.filter((task: any) => {
    const ok = task && typeof task === "object" && (str(task.threadId) ? view.canSeeThread(task.threadId) : view.canSeeProject(task.projectId));
    if (ok && typeof task.id === "string") seen(task.id);
    return ok;
  });
  return { ...value, tasks };
}

/** A thread list result (search hits, settled pages) with only visible threads. */
export function filterThreadListValue(value: any, view: View): any {
  if (view.all || value == null) return value;
  const keep = (item: any) => view.canSeeThread(typeof item?.threadId === "string" ? item.threadId : item);
  if (Array.isArray(value)) return value.filter(keep);
  if (typeof value !== "object") return value;
  const out: any = { ...value };
  for (const key of ["threads", "hits", "results", "items"]) {
    if (Array.isArray(value[key])) out[key] = value[key].filter(keep);
  }
  return out;
}

/** Threads T3 reported on the shared shell stream: enough to tell which Bot a thread belongs to. */
export function createThreadIndex(): ThreadLookup & { apply(event: any): void; size(): number } {
  const threads = new Map<string, ThreadRef>();
  const put = (thread: any) => {
    if (!thread || typeof thread.id !== "string") return;
    threads.set(thread.id, {
      id: thread.id,
      projectId: typeof thread.projectId === "string" ? thread.projectId : null,
      lineage: thread.lineage && typeof thread.lineage === "object"
        ? { rootThreadId: str(thread.lineage.rootThreadId), parentThreadId: str(thread.lineage.parentThreadId) }
        : null,
    });
  };
  return {
    get: (id) => threads.get(id),
    size: () => threads.size,
    apply(event) {
      if (!event || typeof event !== "object") return;
      if (event.kind === "snapshot" && Array.isArray(event.snapshot?.threads)) {
        // Project-only enrichment snapshots carry no roster; only full ones add threads (never remove: a
        // stale entry only keeps a thread with the Bot it already belonged to).
        for (const thread of event.snapshot.threads) put(thread);
        return;
      }
      if (event.thread && typeof event.thread === "object") put(event.thread);
      if (event.kind === "thread.removed" && typeof event.threadId === "string") threads.delete(event.threadId);
    },
  };
}

/** Store-backed helper: the bot slugs one actor can see, for routes that only need slugs. */
export function visibleSlugs(store: Pick<TeamStore, "allBotAccess">, actor: Actor, slugs: string[]): string[] {
  if (isAdmin(actor)) return slugs;
  const access = store.allBotAccess();
  return slugs.filter((slug) => {
    const a = access.get(slug);
    return !a || a.visibility === "shared" || a.ownerId === actor.id;
  });
}
