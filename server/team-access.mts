// Team mode access rules: who is asking (an Actor), what they may do with each Bot (a View), and the
// decisions for HTTP routes and T3 RPC requests made by members.
//
// The model follows OpenBot's agent access: each Bot has a level for each member.
//   none   the member doesn't see the Bot: lists, events and streams leave it out, its routes refuse.
//   view   read its conversations, files and memory; every write is refused.
//   chat   also send, react, stop, reset, answer its prompts and approvals, start conversations.
//   manage also change its settings, instructions, memory and routines. Deleting a Bot stays admin-only.
// Admins (the owner and anyone promoted) always manage and are not filtered. Members are default-deny:
// only the routes and RPC tags listed here pass, each checked against the member's level for that Bot.
//
// Levels are a rule inside the app, not a wall between Bots: every Bot runs as the same OS user, so a
// Bot with full access can read another Bot's folder. Isolation between people needs separate machines.
import { levelRank, OWNER_ID, type AccessLevel, type TeamRole } from "./team-store.mts";

export type Actor = { id: string; name: string; role: TeamRole; owner: boolean };

export const OWNER_ACTOR: Actor = Object.freeze({ id: OWNER_ID, name: "Owner", role: "admin", owner: true });

export const isAdmin = (actor: Actor | null | undefined) => actor?.role === "admin";

const atLeast = (level: AccessLevel, need: AccessLevel) => levelRank(level) >= levelRank(need);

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

/** What one actor may do right now. */
export interface View {
  readonly actor: Actor;
  readonly all: boolean;
  botLevel(slug: string): AccessLevel;
  canSeeBot(slug: string): boolean;
  canChatBot(slug: string): boolean;
  canManageBot(slug: string): boolean;
  projectLevel(projectId: unknown): AccessLevel;
  canSeeProject(projectId: unknown): boolean;
  canManageProject(projectId: unknown): boolean;
  canSeeWorkspace(cwd: unknown): boolean;
  threadLevel(thread: unknown): AccessLevel;
  canSeeThread(thread: unknown): boolean;
  canChatThread(thread: unknown): boolean;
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

const ADMIN_VIEW = (actor: Actor): View => ({
  actor, all: true,
  botLevel: () => "manage", canSeeBot: () => true, canChatBot: () => true, canManageBot: () => true,
  projectLevel: () => "manage", canSeeProject: () => true, canManageProject: () => true, canSeeWorkspace: () => true,
  threadLevel: () => "manage", canSeeThread: () => true, canChatThread: () => true, grantThread: () => {},
});

/**
 * @param levels the member's level per Bot slug (from TeamStore.levelsFor). A Bot missing here is `none`:
 *   a Bot the gateway hasn't listed yet stays closed until the next refresh.
 */
export function buildView({ actor, bots, levels, threads, granted = new Map() }: {
  actor: Actor;
  bots: ViewBot[];
  levels: Record<string, AccessLevel>;
  threads: ThreadLookup;
  /** Per-connection threads created by this actor that T3 hasn't reported yet (threadId → projectId). */
  granted?: Map<string, string | null>;
}): View {
  if (isAdmin(actor)) return ADMIN_VIEW(actor);
  const botLevel = (slug: string): AccessLevel => levels[slug] ?? "none";
  const projectOwner = new Map<string, string>();
  const rootOwner = new Map<string, string>();
  const workspaces = new Map<string, string>();
  for (const bot of bots) {
    if (bot.projectId && !projectOwner.has(bot.projectId)) projectOwner.set(bot.projectId, bot.slug);
    if (bot.mainThreadId) rootOwner.set(bot.mainThreadId, bot.slug);
    for (const id of bot.ownedThreadIds ?? []) rootOwner.set(id, bot.slug);
    if (bot.workspaceRoot) workspaces.set(normalizePath(bot.workspaceRoot), bot.slug);
  }
  // Adopted Bots share their T3 project with whatever else lives there: only their own roots are theirs.
  const adoptedProjects = new Set(bots.filter((bot) => bot.adopted && bot.projectId).map((bot) => bot.projectId!));

  function threadOwner(thread: ThreadRef): string | undefined {
    const byRoot = rootOwner.get(thread.id) ?? rootOwner.get(thread.lineage?.rootThreadId ?? "") ?? rootOwner.get(thread.lineage?.parentThreadId ?? "");
    if (byRoot) return byRoot;
    const pid = thread.projectId ?? "";
    if (adoptedProjects.has(pid)) return undefined;
    return projectOwner.get(pid);
  }

  const projectLevel = (projectId: unknown): AccessLevel => {
    const pid = str(projectId);
    const slug = pid ? projectOwner.get(pid) : undefined;
    return slug ? botLevel(slug) : "none";
  };

  function threadLevel(input: unknown): AccessLevel {
    if (typeof input === "string") {
      // A granted id only counts until T3 reports the thread: from then on its owner decides, so naming
      // someone else's existing thread as a "new" one gains nothing.
      const reported = threads.get(input);
      if (!reported) {
        if (!granted.has(input)) return "none";
        const pid = granted.get(input);
        return pid ? projectLevel(pid) : "chat";
      }
      const slug = threadOwner(reported);
      return slug ? botLevel(slug) : "none";
    }
    // A thread object straight from T3 (a shell event) is fresher than the index.
    if (input && typeof input === "object" && typeof (input as ThreadRef).id === "string") {
      const slug = threadOwner(input as ThreadRef);
      return slug ? botLevel(slug) : "none";
    }
    return "none";
  }

  return {
    actor, all: false,
    botLevel,
    canSeeBot: (slug) => atLeast(botLevel(slug), "view"),
    canChatBot: (slug) => atLeast(botLevel(slug), "chat"),
    canManageBot: (slug) => atLeast(botLevel(slug), "manage"),
    projectLevel,
    canSeeProject: (projectId) => atLeast(projectLevel(projectId), "view"),
    canManageProject: (projectId) => atLeast(projectLevel(projectId), "manage"),
    canSeeWorkspace(cwd) {
      const dir = str(cwd);
      if (!dir) return false;
      const target = normalizePath(dir);
      for (const [root, slug] of workspaces) {
        if ((target === root || target.startsWith(root + "/")) && atLeast(botLevel(slug), "view")) return true;
      }
      return false;
    },
    threadLevel,
    canSeeThread: (thread) => atLeast(threadLevel(thread), "view"),
    canChatThread: (thread) => atLeast(threadLevel(thread), "chat"),
    grantThread(threadId, projectId) {
      if (threads.get(threadId)) return;
      if (granted.size > 5000) granted.clear();
      granted.set(threadId, projectId);
    },
  };
}

// ---------- HTTP rules for members ----------

export type RestRule =
  | { kind: "allow" }
  | { kind: "deny"; reason?: string }
  | { kind: "list-bots" }
  | { kind: "create-bot" }
  | { kind: "bot"; slug: string; need: AccessLevel }
  | { kind: "bot-body"; need: AccessLevel }
  | { kind: "thread"; threadId: string; need: AccessLevel }
  | { kind: "thread-body"; need: AccessLevel }
  | { kind: "thread-previews" }
  | { kind: "room-members" }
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
  // Rooms (group chats) are open to every member, as OpenBot's channels are. Adding a Bot checks chat.
  ["/api/rooms", new Set(["GET"])],
]);

const ADMIN_ONLY = "Only an admin can do that.";

/** What a member's request to `path` needs. Anything not listed is admin-only. */
export function memberRestRule(method: string, path: string, url: URL): RestRule {
  const m = method.toUpperCase();
  if (allowExact.get(path)?.has(m)) return { kind: "allow" };
  if (path === "/api/events" && m === "GET") return { kind: "events" };
  if (path === "/api/bots" && m === "GET") return { kind: "list-bots" };
  if (path === "/api/bots" && m === "POST") return { kind: "create-bot" };
  if ((path === "/api/memory" || path === "/api/instructions") && m === "GET") {
    return { kind: "bot", slug: url.searchParams.get("slug") ?? "", need: "view" };
  }
  if ((path === "/api/memory" || path === "/api/instructions") && m === "PUT") return { kind: "bot-body", need: "manage" };
  let match: RegExpExecArray | null;
  if ((match = new RegExp(`^/api/bots/${SLUG}/(avatar(?:/[a-f0-9]{64})?\\.png|badge\\.png|budget)$`).exec(path)) && m === "GET") {
    return { kind: "bot", slug: match[1], need: "view" };
  }
  if ((match = new RegExp(`^/api/bots/${SLUG}/memory/notes(?:/[^/]+)?$`).exec(path)) && m === "GET") {
    return { kind: "bot", slug: match[1], need: "view" };
  }
  if ((match = new RegExp(`^/api/bots/${SLUG}$`).exec(path))) {
    if (m === "GET") return { kind: "bot", slug: match[1], need: "view" };
    if (m === "PUT") return { kind: "bot", slug: match[1], need: "manage" };
    if (m === "DELETE") return { kind: "deny", reason: "Only an admin can delete a Bot." };
  }
  if (path === "/api/thread-meta" && m === "GET") return { kind: "thread", threadId: url.searchParams.get("thread") ?? "", need: "view" };
  if ((path === "/api/thread-meta/reactions" || path === "/api/thread-meta/voice-calls") && m === "POST") return { kind: "thread-body", need: "chat" };
  if (path === "/api/thread-previews" && m === "POST") return { kind: "thread-previews" };
  if ((match = /^\/api\/t3\/threads\/([^/]+)\/(snooze|tags)$/.exec(path)) && (m === "POST" || m === "PUT")) {
    try { return { kind: "thread", threadId: decodeURIComponent(match[1]), need: "chat" }; } catch { return { kind: "deny" }; }
  }
  // Rooms: create and change membership need chat on every Bot named; delete stays with admins.
  if (path === "/api/rooms" && m === "POST") return { kind: "room-members" };
  if ((match = /^\/api\/rooms\/([^/]+)$/.exec(path))) {
    if (m === "GET") return { kind: "allow" };
    if (m === "PATCH") return { kind: "room-members" };
    if (m === "DELETE") return { kind: "deny", reason: "Only an admin can delete a room." };
  }
  if (/^\/api\/rooms\/[^/]+\/(messages|stop|reset)$/.test(path) && m === "POST") return { kind: "allow" };
  if (path.startsWith("/t3/")) return { kind: "t3-http", path };
  return { kind: "deny", reason: ADMIN_ONLY };
}

/** T3 HTTP paths (behind /t3/, this machine only) a member may use. The chat socket is filtered separately. */
export function memberT3HttpRule(method: string, t3Path: string): { allow: true } | { thread: string } | { allow: false } {
  const m = method.toUpperCase();
  const history = /^\/api\/orchestration\/threads\/([^/?]+)\/[a-z-]+$/.exec(t3Path);
  if (history && (m === "GET" || m === "HEAD")) {
    try { return { thread: decodeURIComponent(history[1]) }; } catch { return { allow: false }; }
  }
  if (m !== "GET" && m !== "HEAD") {
    // Attachment uploads go to a URL the RPC filter only issues for threads the member can chat in.
    return m === "PUT" && /^\/(api\/)?attachments\/uploads\/[A-Za-z0-9_-]{8,}/.test(t3Path) ? { allow: true } : { allow: false };
  }
  // Like OpenBot (a known limit there too), an attachment URL isn't checked against its Bot; its id is random.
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

/** Where a routine runs: its thread or its project. */
export type TaskScope = { threadId: string | null; projectId: string | null };

// Server-wide reads with nothing per-Bot in them. Anything listing threads or machines is filtered or denied.
const allowAll = new Set([
  "server.getConfig", "subscribeServerConfig", "subscribeDeviceState", "server.setHtmlPreviewTheme",
]);

/** Reading a conversation: view. */
const threadReads = new Set([
  "orchestration.subscribeThread", "orchestration.getThreadProjection", "orchestration.getTurnDiff",
  "orchestration.getThreadFamily", "orchestration.searchThread", "peerLinks.subscribeThread", "preview.list",
]);

/** Acting in a conversation: chat. */
const threadWrites = new Set([
  "orchestration.forceStopThread", "threadHandoff.options", "threadHandoff.start", "threadHandoff.cancel",
  "preview.open", "preview.close", "secrets.answerRequest", "agentFeedback.answerRequest", "peerLinks.answerRequest",
]);

const workspaceReads = new Set(["projects.listEntries", "projects.searchEntries", "projects.readFile"]);

/** Commands a member may send with chat access to the conversation's Bot. */
const chatCommands = new Set([
  "message.dispatch", "thread.create", "thread.launch", "thread.stop", "thread.delete", "thread.archive",
  "thread.fork", "thread.visit", "thread.settle", "thread.group.set", "thread.tags.set", "thread.snooze.set",
  "subagent.stop", "queue.resume", "queued-run.cancel", "queued-run.start", "queued-run.edit",
  "queued-run.reorder", "queued-message.promote-to-steer", "checkpoint.rollback",
]);

const deny = (reason: string): RpcDecision => ({ allow: false, reason });
const NOT_SHARED = "That Bot isn't shared with you.";
const VIEW_ONLY = "You can read this Bot but not write to it.";
const MANAGE_ONLY = "Only someone who manages this Bot can change that.";

/** Refusal for a level below `need`: hidden Bots read as unknown, visible ones say why. */
function below(level: AccessLevel, need: AccessLevel): RpcDecision | null {
  if (atLeast(level, need)) return null;
  if (level === "none") return deny(NOT_SHARED);
  return deny(need === "manage" ? MANAGE_ONLY : VIEW_ONLY);
}

/** Prefixes a member's chat message with their name, so the Bot and teammates know who wrote it. */
export function attributeText(text: unknown, actor: Actor): unknown {
  if (typeof text !== "string" || actor.owner) return text;
  const tag = `[${actor.name}]`;
  return text.startsWith(tag) ? text : `${tag} ${text}`;
}

export function memberRpcDecision(tag: string, payload: any, view: View, opts: { knownTask?: (id: string) => TaskScope | undefined } = {}): RpcDecision {
  if (view.all) return { allow: true };
  const p = payload && typeof payload === "object" ? payload : {};
  if (allowAll.has(tag)) return { allow: true };
  if (tag === "orchestration.subscribeShell" || tag === "orchestration.getArchivedShellSnapshot") return { allow: true, filter: "shell" };
  if (tag === "orchestration.searchThreads" || tag === "orchestration.getOlderSettledThreads") return { allow: true, filter: "thread-list" };
  if (threadReads.has(tag)) return below(view.threadLevel(str(p.threadId)), "view") ?? { allow: true };
  if (threadWrites.has(tag)) return below(view.threadLevel(str(p.threadId)), "chat") ?? { allow: true };
  if (workspaceReads.has(tag)) return view.canSeeWorkspace(p.cwd) ? { allow: true } : deny(NOT_SHARED);
  if (tag === "assets.createUrl" || tag === "attachments.createUploadUrl") {
    const need: AccessLevel = tag === "assets.createUrl" ? "view" : "chat";
    const resource = p.resource && typeof p.resource === "object" ? p.resource : p;
    if (str(resource.threadId)) return below(view.threadLevel(resource.threadId), need) ?? { allow: true };
    if (str(resource.projectId)) return below(view.projectLevel(resource.projectId), need) ?? { allow: true };
    if (str(resource.cwd) && need === "view") return view.canSeeWorkspace(resource.cwd) ? { allow: true } : deny(NOT_SHARED);
    return deny("Members can only open files from their Bots.");
  }
  if (tag === "orchestration.launchThread") {
    const refused = below(view.projectLevel(p.projectId), "chat");
    if (refused) return refused;
    const threadId = str(p.threadId);
    return { allow: true, ...(threadId ? { grant: { threadId, projectId: str(p.projectId) } } : {}) };
  }
  if (tag === "orchestration.dispatchCommand") return memberCommandDecision(p, view);
  if (tag === "projects.mutate") {
    if (p.type === "project.update") {
      if ("archived" in p) return deny("Only an admin can archive a Bot.");
      return below(view.projectLevel(p.projectId), "manage") ?? { allow: true };
    }
    return deny(ADMIN_ONLY);
  }
  // Routines are Bot settings: listing needs view, any change (or running one now) needs manage.
  if (tag === "scheduledTasks.subscribe") return { allow: true, filter: "tasks" };
  if (tag === "scheduledTasks.upsert") {
    const id = str(p.id);
    if (id) {
      const scope = opts.knownTask?.(id);
      if (!scope) return deny(NOT_SHARED);
      const refused = below(scopeLevel(scope, view), "manage");
      if (refused) return refused;
    }
    const target: TaskScope = { threadId: str(p.threadId), projectId: str(p.projectId) };
    if (!target.threadId && !target.projectId) return deny("Routines must belong to a Bot.");
    return below(scopeLevel(target, view), "manage") ?? { allow: true, filter: "task-result" };
  }
  if (tag.startsWith("scheduledTasks.")) {
    const id = str(p.id);
    const scope = id ? opts.knownTask?.(id) : undefined;
    if (!scope) return deny(NOT_SHARED);
    return below(scopeLevel(scope, view), "manage") ?? { allow: true };
  }
  return deny(ADMIN_ONLY);
}

function scopeLevel(scope: TaskScope, view: View): AccessLevel {
  return scope.threadId ? view.threadLevel(scope.threadId) : view.projectLevel(scope.projectId);
}

function memberCommandDecision(command: any, view: View): RpcDecision {
  const type = str(command.type);
  if (!type || !chatCommands.has(type)) return deny(ADMIN_ONLY);
  if (type === "thread.create" || type === "thread.launch") {
    const refused = below(view.projectLevel(command.projectId), "chat");
    if (refused) return refused;
    const threadId = str(command.threadId);
    return { allow: true, ...(threadId ? { grant: { threadId, projectId: str(command.projectId) } } : {}) };
  }
  if (type === "thread.fork") {
    // Forks (side chats) name their source and the new thread; the new one belongs to the same Bot.
    const source = str(command.sourceThreadId);
    const target = str(command.targetThreadId);
    if (!source || !target) return deny(NOT_SHARED);
    return below(view.threadLevel(source), "chat") ?? { allow: true, grant: { threadId: target, projectId: null } };
  }
  const threadId = str(command.threadId);
  const refused = below(view.threadLevel(threadId), "chat");
  if (refused) return refused;
  if (type === "message.dispatch") return { allow: true, rewrite: { ...command, text: attributeText(command.text, view.actor) } };
  return { allow: true };
}

/** Values of a `scheduledTasks.subscribe` chunk with only the routines of visible Bots. Reports their scope. */
export function filterTasksValue(value: any, view: View, seen: (id: string, scope: TaskScope) => void): any {
  if (view.all || !value || typeof value !== "object" || !Array.isArray(value.tasks)) return value;
  const tasks = value.tasks.filter((task: any) => {
    if (!task || typeof task !== "object") return false;
    const scope: TaskScope = { threadId: str(task.threadId), projectId: str(task.projectId) };
    const ok = atLeast(scopeLevel(scope, view), "view");
    if (ok && typeof task.id === "string") seen(task.id, scope);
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
        // Project-only enrichment snapshots carry no roster; full ones add threads (never remove: a stale
        // entry only keeps a thread with the Bot it already belonged to).
        for (const thread of event.snapshot.threads) put(thread);
        return;
      }
      if (event.thread && typeof event.thread === "object") put(event.thread);
      if (event.kind === "thread.removed" && typeof event.threadId === "string") threads.delete(event.threadId);
    },
  };
}
