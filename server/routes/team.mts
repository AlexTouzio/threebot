// Team mode routes.
//   Public (before sign-in): GET /api/team/invite?token=…, POST /api/team/join
//   Signed in:               GET /api/team/me, PUT /api/team/me/password, PUT /api/team/bots/:slug
//   Admins:                  GET /api/team, POST /api/team/invites, DELETE /api/team/invites/:id,
//                            PATCH /api/team/users/:id, PUT /api/team/users/:id/password, DELETE /api/team/users/:id
import type { IncomingMessage } from "node:http";
import { createLoginLimiter, type LoginLimiter } from "../auth-limiter.mts";
import { isAdmin, type Actor } from "../team-access.mts";
import { OWNER_ID, TeamError, type TeamStore } from "../team-store.mts";
import { createRouter, type SendFn } from "./router.mts";

const NO_STORE = { "cache-control": "no-store" };

export function createTeamRoutes({
  store,
  identify,
  canInvite,
  makeMemberSession,
  cookieName,
  isHttps,
  readBody,
  requireJson,
  send,
  botExists,
  visibleBotSlugs,
  onChange,
  limiter = createLoginLimiter({ freeAttempts: 6 }),
}: {
  store: TeamStore;
  identify: (req: IncomingMessage) => Promise<Actor | null>;
  /** Invites need an owner sign-in that strangers can't use (a password, Cloudflare Access, Tailscale). */
  canInvite: () => Promise<boolean>;
  makeMemberSession: (userId: string) => string;
  cookieName: string;
  isHttps: (req: IncomingMessage) => boolean;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
  send: SendFn;
  botExists: (slug: string) => Promise<boolean>;
  /** Slugs of the Bots this actor can see. */
  visibleBotSlugs: (actor: Actor) => Promise<string[]>;
  /** Called after any change that affects what people see (closes stale sockets, refreshes lists). */
  onChange?: (what: { userId?: string; slug?: string }) => void;
  limiter?: LoginLimiter;
}) {
  const router = createRouter();

  async function requireActor(req: IncomingMessage): Promise<Actor> {
    const actor = await identify(req);
    if (!actor) throw new TeamError("login required", 401);
    return actor;
  }

  async function requireAdmin(req: IncomingMessage): Promise<Actor> {
    const actor = await requireActor(req);
    if (!isAdmin(actor)) throw new TeamError("Only an admin can do that.", 403);
    return actor;
  }

  const wrap = (handler: (ctx: { req: IncomingMessage; res: any; url: URL; match: RegExpExecArray | null }) => Promise<unknown>) =>
    async (ctx: { req: IncomingMessage; res: any; url: URL; match: RegExpExecArray | null }) => {
      try {
        return await handler(ctx);
      } catch (error) {
        if (error instanceof TeamError) return send(ctx.res, error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) }, NO_STORE);
        throw error;
      }
    };

  // ---------- Public ----------

  router.get("/api/team/invite", wrap(async ({ res, url }) => {
    const invite = store.openInvite(url.searchParams.get("token"));
    if (!invite) return send(res, 410, { valid: false, error: "This invite link is no longer valid. Ask for a new one." }, NO_STORE);
    return send(res, 200, { valid: true, role: invite.role, name: invite.name, expiresAt: invite.expiresAt }, NO_STORE);
  }));

  router.post("/api/team/join", wrap(async ({ req, res }) => {
    requireJson(req);
    const key = `join:${req.socket.remoteAddress ?? "?"}`;
    const state = limiter.check(key);
    if (!state.allowed) return send(res, 429, { error: `Too many attempts. Try again in ${Math.max(1, state.retryAfterSeconds)}s.` }, NO_STORE);
    const body = await readBody(req, 4096);
    let user;
    try {
      user = await store.acceptInvite({ token: body?.token, username: body?.username, name: body?.name, password: body?.password });
    } catch (error) {
      if (error instanceof TeamError && error.code === "invite_invalid") limiter.recordFailure(key);
      throw error;
    }
    limiter.recordSuccess(key);
    onChange?.({ userId: user.id });
    const secure = isHttps(req) ? "; Secure" : "";
    return send(res, 200, { ok: true, user: { id: user.id, name: user.name, role: user.role } }, {
      ...NO_STORE,
      "set-cookie": `${cookieName}=${makeMemberSession(user.id)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}${secure}`,
    });
  }));

  // ---------- Signed in ----------

  router.get("/api/team/me", wrap(async ({ req, res }) => {
    const actor = await requireActor(req);
    const user = actor.owner ? null : store.getUser(actor.id);
    return send(res, 200, {
      user: { id: actor.id, name: actor.name, role: actor.role, owner: actor.owner, username: user?.username ?? null },
      team: store.teamActive(),
    }, NO_STORE);
  }));

  router.put("/api/team/me/password", wrap(async ({ req, res }) => {
    requireJson(req);
    const actor = await requireActor(req);
    if (actor.owner) throw new TeamError("Change the app password in Settings → Remote access.", 400);
    const body = await readBody(req, 4096);
    const user = store.getUser(actor.id);
    if (!user || !(await store.verifyLogin(user.username, body?.current))) throw new TeamError("Your current password is wrong.", 403, "password_wrong");
    await store.setPassword(actor.id, body?.password);
    return send(res, 200, { ok: true }, NO_STORE);
  }));

  /** Who owns each Bot this person can see, and whether it's shared: drives the sharing switch and badges. */
  router.get("/api/team/bots", wrap(async ({ req, res }) => {
    const actor = await requireActor(req);
    const slugs = await visibleBotSlugs(actor);
    const people = new Map(store.listUsers().map((user) => [user.id, user.name]));
    const bots = Object.fromEntries(slugs.map((slug) => {
      const access = store.botAccess(slug);
      return [slug, { ...access, ownerName: access.ownerId === OWNER_ID ? "Owner" : people.get(access.ownerId) ?? "Someone", mine: access.ownerId === actor.id }];
    }));
    return send(res, 200, { bots }, NO_STORE);
  }));

  /** Share or unshare a Bot. Its owner or an admin may; only admins may hand it to someone else. */
  router.put(/^\/api\/team\/bots\/([a-z0-9][a-z0-9-]{0,62})$/, wrap(async ({ req, res, match }) => {
    requireJson(req);
    const actor = await requireActor(req);
    const slug = match![1];
    if (!(await botExists(slug))) throw new TeamError("No such Bot.", 404);
    const current = store.botAccess(slug);
    if (!isAdmin(actor) && current.ownerId !== actor.id) throw new TeamError("Only the Bot's owner or an admin can change who sees it.", 403);
    const body = await readBody(req, 4096);
    const visibility = body?.visibility === "private" || body?.visibility === "shared" ? body.visibility : undefined;
    let ownerId: string | undefined;
    if (typeof body?.ownerId === "string" && body.ownerId !== current.ownerId) {
      if (!isAdmin(actor)) throw new TeamError("Only an admin can give a Bot to someone else.", 403);
      if (body.ownerId !== OWNER_ID && !store.activeUser(body.ownerId)) throw new TeamError("No such person.", 404);
      ownerId = body.ownerId;
    }
    const access = store.setBotAccess(slug, { visibility, ownerId });
    onChange?.({ slug });
    return send(res, 200, { access }, NO_STORE);
  }));

  // ---------- Admins ----------

  router.get("/api/team", wrap(async ({ req, res }) => {
    await requireAdmin(req);
    const bots = Object.fromEntries(store.allBotAccess());
    return send(res, 200, { users: store.listUsers(), invites: store.listInvites(), bots, canInvite: await canInvite() }, NO_STORE);
  }));

  router.post("/api/team/invites", wrap(async ({ req, res }) => {
    requireJson(req);
    const actor = await requireAdmin(req);
    if (!(await canInvite())) {
      throw new TeamError("Set an app password (or Cloudflare Access) first: without one, anyone who can open this app would be the owner.", 409, "owner_login_needed");
    }
    const body = await readBody(req, 4096);
    const { token, invite } = store.createInvite({ role: body?.role === "admin" ? "admin" : "member", name: body?.name, createdBy: actor.id });
    return send(res, 200, { invite, token, path: `/?join=${encodeURIComponent(token)}` }, NO_STORE);
  }));

  router.delete(/^\/api\/team\/invites\/([0-9a-f-]{36})$/, wrap(async ({ req, res, match }) => {
    await requireAdmin(req);
    return send(res, store.revokeInvite(match![1]) ? 200 : 404, { ok: true }, NO_STORE);
  }));

  router.patch(/^\/api\/team\/users\/([0-9a-f-]{36})$/, wrap(async ({ req, res, match }) => {
    requireJson(req);
    const actor = await requireAdmin(req);
    const id = match![1];
    const body = await readBody(req, 4096);
    if (id === actor.id && (body?.role === "member" || body?.disabled === true)) throw new TeamError("You can't demote or disable yourself.", 400);
    const user = store.updateUser(id, { name: body?.name, role: body?.role, disabled: body?.disabled });
    onChange?.({ userId: id });
    return send(res, 200, { user }, NO_STORE);
  }));

  router.put(/^\/api\/team\/users\/([0-9a-f-]{36})\/password$/, wrap(async ({ req, res, match }) => {
    requireJson(req);
    await requireAdmin(req);
    const body = await readBody(req, 4096);
    await store.setPassword(match![1], body?.password);
    onChange?.({ userId: match![1] });
    return send(res, 200, { ok: true }, NO_STORE);
  }));

  router.delete(/^\/api\/team\/users\/([0-9a-f-]{36})$/, wrap(async ({ req, res, match }) => {
    const actor = await requireAdmin(req);
    if (match![1] === actor.id) throw new TeamError("You can't remove yourself.", 400);
    const removed = store.removeUser(match![1]);
    onChange?.({ userId: match![1] });
    return send(res, removed ? 200 : 404, { ok: removed }, NO_STORE);
  }));

  return { handle: router.handle };
}
