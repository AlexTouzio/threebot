// Team mode runtime: ties the team store and access rules into the gateway.
//
// gate() runs before every authenticated /api and /t3 handler. Admins pass straight through. Members get
// only what team-access.mts allows, with Bot lists filtered and new Bots recorded as their own (private).
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { createEventStream, type EventStream, type GatewayEventName } from "./routes/events.mts";
import {
  buildView,
  createThreadIndex,
  filterBotList,
  isAdmin,
  memberRestRule,
  memberT3HttpRule,
  type Actor,
  type View,
  type ViewBot,
} from "./team-access.mts";
import { levelRank, type AccessLevel } from "./team-store.mts";
import { createMemberRpcFilter, type MemberRpcFilter } from "./team-ws.mts";
import { createTeamStore, type TeamStore } from "./team-store.mts";

type SendFn = (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => void;

const BOTS_TTL_MS = 2_000;
const atLeast = (level: AccessLevel, need: AccessLevel) => levelRank(level) >= levelRank(need);
/** Gateway events members receive, without payloads: each only tells the app to refetch (filtered) data. */
const MEMBER_EVENTS = new Set<GatewayEventName>(["bots", "rooms"]);

export function createTeam({ appDir, listBots, send, readBody, environmentPath, log = console.warn }: {
  appDir: string;
  listBots: () => Promise<ViewBot[]>;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  environmentPath: (pathname: string) => { environmentId: string | null; path: string };
  log?: (line: string) => void;
}) {
  const store: TeamStore = createTeamStore(path.join(appDir, "team.db"));
  const threads = createThreadIndex();

  let botsCache: { at: number; bots: ViewBot[] } | null = null;
  let botsLoading: Promise<ViewBot[]> | null = null;
  async function bots(): Promise<ViewBot[]> {
    if (botsCache && Date.now() - botsCache.at < BOTS_TTL_MS) return botsCache.bots;
    botsLoading ??= listBots().then((list) => { botsCache = { at: Date.now(), bots: list }; return list; }).finally(() => { botsLoading = null; });
    return botsLoading;
  }
  const invalidateBots = () => { botsCache = null; };

  /** The actor as they are now: a member's role or removal applies to sockets that were already open. */
  function current(actor: Actor): Actor | null {
    if (actor.owner) return actor;
    const user = store.activeUser(actor.id);
    return user ? { ...actor, name: user.name, role: user.role } : null;
  }

  const NOBODY_BOTS: ViewBot[] = [];
  // Levels are read per socket frame: cache them per person until the access set or the Bot list changes.
  const levelCache = new Map<string, { version: number; list: ViewBot[]; levels: Record<string, AccessLevel> }>();
  function levelsOf(userId: string, list: ViewBot[]): Record<string, AccessLevel> {
    const version = store.version();
    const hit = levelCache.get(userId);
    if (hit && hit.version === version && hit.list === list) return hit.levels;
    const levels = store.levelsFor(userId, list.map((bot) => bot.slug));
    if (levelCache.size > 500) levelCache.clear();
    levelCache.set(userId, { version, list, levels });
    return levels;
  }

  function viewWith(actor: Actor, list: ViewBot[], granted?: Map<string, string | null>): View {
    const live = current(actor);
    // A removed or disabled member keeps an open socket only until its next frame, and sees nothing meanwhile.
    if (!live) return buildView({ actor: { ...actor, role: "member" }, bots: NOBODY_BOTS, levels: {}, threads });
    return buildView({ actor: live, bots: list, levels: isAdmin(live) ? {} : levelsOf(live.id, list), threads, granted });
  }

  async function viewFor(actor: Actor): Promise<View> {
    return viewWith(actor, await bots());
  }

  // ---------- Events: members get a separate, payload-free stream ----------
  const memberEvents: EventStream = createEventStream();
  /** Wraps the gateway's event stream so members hear "something changed" for the events they may refetch. */
  function wrapEvents(events: EventStream) {
    const emit = events.emit;
    events.emit = (name, data) => {
      if (name === "bots") invalidateBots();
      emit(name, data);
      if (MEMBER_EVENTS.has(name)) memberEvents.emit(name, {});
    };
    return events;
  }

  // ---------- Requests ----------

  /** Reads a JSON body once and lets the real handler read it again. */
  async function peekBody(req: IncomingMessage, limit = 1 << 20): Promise<any> {
    const body = await readBody(req, limit);
    const raw = Buffer.from(JSON.stringify(body));
    Object.defineProperty(req, Symbol.asyncIterator, {
      configurable: true,
      value: async function* () { yield raw; },
    });
    return body;
  }

  /** Lets the handler answer, then hands its JSON body to `after` (for recording ownership). */
  function onJsonResponse(res: ServerResponse, after: (status: number, body: any) => void) {
    const end = res.end.bind(res);
    (res as any).end = (chunk?: any, ...rest: any[]) => {
      try {
        if (chunk && (typeof chunk === "string" || Buffer.isBuffer(chunk))) after(res.statusCode, JSON.parse(chunk.toString()));
      } catch { /* not JSON */ }
      return end(chunk, ...rest);
    };
  }

  const deny = (res: ServerResponse, message = "Only an admin can do that.") => send(res, 403, { error: message, code: "team_forbidden" });

  /**
   * Decides a signed-in request. Returns true when it was answered here (denied, or served filtered);
   * false when the gateway should run its normal handler.
   */
  async function gate(req: IncomingMessage, res: ServerResponse, url: URL, actor: Actor): Promise<boolean> {
    const live = current(actor);
    if (!live) { send(res, 401, { error: "login required" }); return true; }
    const method = (req.method ?? "GET").toUpperCase();
    if (isAdmin(live)) {
      // A deleted Bot loses its levels, so a later Bot with the same name starts open like any new one.
      const deleted = /^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})$/.exec(url.pathname);
      if (deleted && method === "DELETE") onJsonResponse(res, (status) => { if (status === 200) { store.forgetBot(deleted[1]); invalidateBots(); } });
      return false;
    }
    const rule = memberRestRule(method, url.pathname, url);
    const view = await viewFor(live);
    const refuse = (level: AccessLevel, need: AccessLevel) => {
      if (level === "none") return deny(res, "That Bot isn't shared with you.");
      return deny(res, need === "manage" ? "Only someone who manages this Bot can change that." : "You can read this Bot but not write to it.");
    };
    switch (rule.kind) {
      case "allow":
        return false;
      case "deny":
        deny(res, rule.reason);
        return true;
      case "events":
        memberEvents.handle(req, res);
        return true;
      case "list-bots": {
        // Same shape as GET /api/bots, from the same source, minus what this member can't see.
        invalidateBots();
        const list = await listBots();
        send(res, 200, { bots: filterBotList(list, view) }, { "cache-control": "private, no-cache" });
        return true;
      }
      case "create-bot": {
        // Members may make Bots, as in OpenBot. A new Bot is open to everyone until an admin closes it.
        const input = await peekBody(req, 8 << 20);
        const env = typeof input?.environmentId === "string" ? input.environmentId : null;
        if (env && env !== "local") { deny(res, "Members can only make Bots on this machine."); return true; }
        onJsonResponse(res, (status) => { if (status === 200) invalidateBots(); });
        return false;
      }
      case "bot": {
        const level = view.botLevel(rule.slug);
        if (!atLeast(level, rule.need)) { refuse(level, rule.need); return true; }
        return false;
      }
      case "bot-body": {
        const body = await peekBody(req);
        const slug = typeof body?.slug === "string" ? body.slug : "";
        const level = view.botLevel(slug);
        if (!atLeast(level, rule.need)) { refuse(level, rule.need); return true; }
        // Shared memory is read by every Bot in the business: only admins write it (like OpenBot's shared instructions).
        if (body?.scope === "shared") { deny(res, "Only an admin can change the team's shared memory."); return true; }
        return false;
      }
      case "thread": {
        const level = view.threadLevel(rule.threadId);
        if (!atLeast(level, rule.need)) { refuse(level, rule.need); return true; }
        return false;
      }
      case "thread-body": {
        const body = await peekBody(req, 64 * 1024);
        const level = view.threadLevel(typeof body?.threadId === "string" ? body.threadId : "");
        if (!atLeast(level, rule.need)) { refuse(level, rule.need); return true; }
        return false;
      }
      case "thread-previews": {
        const body = await peekBody(req);
        const stamps = body?.stamps && typeof body.stamps === "object" && !Array.isArray(body.stamps) ? body.stamps : {};
        const visible = Object.fromEntries(Object.entries(stamps).filter(([threadId]) => view.canSeeThread(threadId)));
        const raw = Buffer.from(JSON.stringify({ ...body, stamps: visible }));
        Object.defineProperty(req, Symbol.asyncIterator, { configurable: true, value: async function* () { yield raw; } });
        return false;
      }
      case "room-members": {
        // Adding a Bot to a room needs chat on it (OpenBot checks the same when a channel is saved).
        const body = await peekBody(req, 64 * 1024);
        if (Array.isArray(body?.members)) {
          for (const slug of body.members) {
            const level = view.botLevel(typeof slug === "string" ? slug : "");
            if (!atLeast(level, "chat")) { refuse(level, "chat"); return true; }
          }
        }
        return false;
      }
      case "t3-http": {
        let route;
        try { route = environmentPath(url.pathname); } catch { deny(res); return true; }
        if (route.environmentId) { deny(res, "Members can only use this machine."); return true; }
        const t3 = memberT3HttpRule(method, route.path);
        if ("thread" in t3) {
          if (!view.canSeeThread(t3.thread)) { deny(res, "That conversation isn't shared with you."); return true; }
          return false;
        }
        if (!t3.allow) { deny(res); return true; }
        return false;
      }
    }
    return false;
  }

  /** For the T3 socket: a filter for members, null for admins. Throws when the request has no actor. */
  async function memberFilter(req: IncomingMessage, identify: (req: IncomingMessage) => Promise<Actor | null>): Promise<MemberRpcFilter | null> {
    const actor = await identify(req);
    if (!actor) throw new Error("login required");
    if (isAdmin(current(actor))) return null;
    let list = await bots();
    // The view is rebuilt per frame from the cache, so sharing changes and removals apply to open sockets.
    return createMemberRpcFilter({
      viewFor: (granted) => {
        void bots().then((fresh) => { list = fresh; }).catch(() => {});
        return viewWith(actor, list, granted);
      },
      onDenied: (tag, reason) => log(`team: denied ${tag} for ${actor.name} (${reason})`),
    });
  }

  return {
    store,
    threads,
    gate,
    memberFilter,
    wrapEvents,
    invalidateBots,
    viewFor,
    closeMemberStreams: () => memberEvents.closeAll(),
  };
}

export type Team = ReturnType<typeof createTeam>;
