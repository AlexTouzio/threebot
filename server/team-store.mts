// Team mode storage: people who sign in to this Threebot, one-time invites, and who can see which Bot.
//
// Kept in its own SQLite file (team.db beside the app data) so the fork's team tables never collide with
// upstream migrations in threebot.db. With no member rows the gateway behaves exactly as before: the app
// password (or Cloudflare Access / Tailscale / trusted local) signs in the owner, who is an admin.
import { createHash, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type TeamRole = "admin" | "member";
export type BotVisibility = "shared" | "private";

/** The built-in owner: whoever signs in with the app password or another owner-level method. */
export const OWNER_ID = "owner";

export type TeamUser = {
  id: string;
  username: string;
  name: string;
  role: TeamRole;
  createdAt: string;
  disabledAt: string | null;
};

export type TeamInvite = {
  id: string;
  role: TeamRole;
  name: string | null;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  usedBy: string | null;
};

export type BotAccess = { slug: string; ownerId: string; visibility: BotVisibility };

export const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;
export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
export const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_LENGTH = 1024;

// scrypt N=2^15, r=8, p=1: ~32 MiB and tens of milliseconds per hash on a small VPS.
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };

function scrypt(password: string, salt: Buffer, opts: typeof SCRYPT): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, opts.keylen, { N: opts.N, r: opts.r, p: opts.p, maxmem: opts.maxmem }, (err, key) => err ? reject(err) : resolve(key));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  if (![N, r, p].every((n) => Number.isSafeInteger(n) && n > 0) || N > 1 << 20) return false;
  const salt = Buffer.from(parts[4], "base64");
  const expected = Buffer.from(parts[5], "base64");
  if (!expected.length) return false;
  const key = await scrypt(password, salt, { N, r, p, keylen: expected.length, maxmem: SCRYPT.maxmem * 4 });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** Problems with a proposed password, or null when it is acceptable. */
export function passwordProblem(password: unknown): string | null {
  if (typeof password !== "string") return "Choose a password.";
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (password.length > MAX_PASSWORD_LENGTH) return "That password is too long.";
  return null;
}

export function normalizeUsername(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().toLowerCase();
  return USERNAME_RE.test(name) ? name : null;
}

function cleanName(value: unknown, fallback: string): string {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 60) : "";
  return name || fallback;
}

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

type UserRow = { id: string; username: string; name: string; role: string; pw_hash: string; created_at: string; disabled_at: string | null };
type InviteRow = { id: string; token_hash: string; role: string; name: string | null; created_by: string; created_at: string; expires_at: string; used_at: string | null; used_by: string | null };

const toUser = (row: UserRow): TeamUser => ({
  id: row.id, username: row.username, name: row.name, role: row.role === "admin" ? "admin" : "member",
  createdAt: row.created_at, disabledAt: row.disabled_at,
});
const toInvite = (row: InviteRow): TeamInvite => ({
  id: row.id, role: row.role === "admin" ? "admin" : "member", name: row.name, createdBy: row.created_by,
  createdAt: row.created_at, expiresAt: row.expires_at, usedAt: row.used_at, usedBy: row.used_by,
});

export class TeamError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function createTeamStore(dbPath: string, { now = () => Date.now() }: { now?: () => number } = {}) {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS team_users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
      pw_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      disabled_at TEXT
    );
    CREATE TABLE IF NOT EXISTS team_invites (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
      name TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      used_by TEXT
    );
    CREATE TABLE IF NOT EXISTS team_bot_access (
      slug TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('shared', 'private'))
    );
  `);

  const iso = () => new Date(now()).toISOString();
  let version = 0;
  const changed = () => { version++; };

  function getUser(id: string): TeamUser | null {
    const row = db.prepare("SELECT * FROM team_users WHERE id = ?").get(id) as UserRow | undefined;
    return row ? toUser(row) : null;
  }

  function activeUser(id: string): TeamUser | null {
    const user = getUser(id);
    return user && !user.disabledAt ? user : null;
  }

  function listUsers(): TeamUser[] {
    return (db.prepare("SELECT * FROM team_users ORDER BY created_at").all() as UserRow[]).map(toUser);
  }

  /** Team mode is on once at least one person besides the owner can sign in. */
  function teamActive(): boolean {
    return Boolean(db.prepare("SELECT 1 FROM team_users WHERE disabled_at IS NULL LIMIT 1").get());
  }

  async function verifyLogin(username: unknown, password: unknown): Promise<TeamUser | null> {
    const name = normalizeUsername(username);
    if (!name || typeof password !== "string" || password.length > MAX_PASSWORD_LENGTH) return null;
    const row = db.prepare("SELECT * FROM team_users WHERE username = ?").get(name) as UserRow | undefined;
    if (!row || row.disabled_at) {
      // Same work whether or not the name exists, so timing does not reveal who has an account.
      await hashPassword(password).catch(() => {});
      return null;
    }
    return (await verifyPassword(password, row.pw_hash)) ? toUser(row) : null;
  }

  function createInvite({ role, name, createdBy, ttlMs = INVITE_TTL_MS }: { role: TeamRole; name?: unknown; createdBy: string; ttlMs?: number }) {
    const token = randomBytes(24).toString("base64url");
    const id = randomUUID();
    const createdAt = iso();
    const expiresAt = new Date(now() + ttlMs).toISOString();
    const label = typeof name === "string" && name.trim() ? cleanName(name, "") : null;
    db.prepare("INSERT INTO team_invites (id, token_hash, role, name, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, tokenHash(token), role === "admin" ? "admin" : "member", label, createdBy, createdAt, expiresAt);
    changed();
    return { token, invite: toInvite(db.prepare("SELECT * FROM team_invites WHERE id = ?").get(id) as InviteRow) };
  }

  function listInvites(): TeamInvite[] {
    return (db.prepare("SELECT * FROM team_invites ORDER BY created_at DESC").all() as InviteRow[]).map(toInvite);
  }

  function revokeInvite(id: string): boolean {
    const result = db.prepare("DELETE FROM team_invites WHERE id = ? AND used_at IS NULL").run(id);
    if (result.changes) changed();
    return result.changes > 0;
  }

  /** The invite a token opens, if it is still unused and unexpired. */
  function openInvite(token: unknown): TeamInvite | null {
    if (typeof token !== "string" || token.length < 16 || token.length > 128) return null;
    const row = db.prepare("SELECT * FROM team_invites WHERE token_hash = ?").get(tokenHash(token)) as InviteRow | undefined;
    if (!row || row.used_at || Date.parse(row.expires_at) <= now()) return null;
    return toInvite(row);
  }

  async function acceptInvite({ token, username, name, password }: { token: unknown; username: unknown; name: unknown; password: unknown }): Promise<TeamUser> {
    const invite = openInvite(token);
    if (!invite) throw new TeamError("This invite link is no longer valid. Ask for a new one.", 410, "invite_invalid");
    const handle = normalizeUsername(username);
    if (!handle) throw new TeamError("Pick a username of 2–32 lowercase letters, numbers, dots, dashes or underscores.", 400, "username_invalid");
    if (handle === OWNER_ID) throw new TeamError("That username is taken.", 409, "username_taken");
    const problem = passwordProblem(password);
    if (problem) throw new TeamError(problem, 400, "password_invalid");
    const pwHash = await hashPassword(password as string);
    const id = randomUUID();
    const at = iso();
    db.exec("BEGIN IMMEDIATE");
    try {
      // Re-check inside the transaction: two tabs racing on one link must not both get an account.
      const fresh = db.prepare("SELECT used_at, expires_at FROM team_invites WHERE id = ?").get(invite.id) as Pick<InviteRow, "used_at" | "expires_at"> | undefined;
      if (!fresh || fresh.used_at || Date.parse(fresh.expires_at) <= now()) throw new TeamError("This invite link is no longer valid. Ask for a new one.", 410, "invite_invalid");
      if (db.prepare("SELECT 1 FROM team_users WHERE username = ?").get(handle)) throw new TeamError("That username is taken.", 409, "username_taken");
      db.prepare("INSERT INTO team_users (id, username, name, role, pw_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, handle, cleanName(name, invite.name ?? handle), invite.role, pwHash, at);
      db.prepare("UPDATE team_invites SET used_at = ?, used_by = ? WHERE id = ?").run(at, id, invite.id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    changed();
    return getUser(id)!;
  }

  function updateUser(id: string, patch: { name?: unknown; role?: unknown; disabled?: unknown }): TeamUser {
    const user = getUser(id);
    if (!user) throw new TeamError("No such person.", 404);
    if (patch.name !== undefined) db.prepare("UPDATE team_users SET name = ? WHERE id = ?").run(cleanName(patch.name, user.name), id);
    if (patch.role === "admin" || patch.role === "member") db.prepare("UPDATE team_users SET role = ? WHERE id = ?").run(patch.role, id);
    if (typeof patch.disabled === "boolean") db.prepare("UPDATE team_users SET disabled_at = ? WHERE id = ?").run(patch.disabled ? iso() : null, id);
    changed();
    return getUser(id)!;
  }

  async function setPassword(id: string, password: unknown): Promise<void> {
    const problem = passwordProblem(password);
    if (problem) throw new TeamError(problem, 400, "password_invalid");
    if (!getUser(id)) throw new TeamError("No such person.", 404);
    db.prepare("UPDATE team_users SET pw_hash = ? WHERE id = ?").run(await hashPassword(password as string), id);
    changed();
  }

  /** Removes a person. Their private Bots pass to the owner, still private, so nothing is exposed to the team. */
  function removeUser(id: string): boolean {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE team_bot_access SET owner_id = ? WHERE owner_id = ?").run(OWNER_ID, id);
      const result = db.prepare("DELETE FROM team_users WHERE id = ?").run(id);
      db.exec("COMMIT");
      changed();
      return result.changes > 0;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  // ---------- Bot access ----------

  /** Bots without a row predate team mode (or were made by the owner) and are shared with everyone. */
  function botAccess(slug: string): BotAccess {
    const row = db.prepare("SELECT slug, owner_id, visibility FROM team_bot_access WHERE slug = ?").get(slug) as { slug: string; owner_id: string; visibility: string } | undefined;
    return row
      ? { slug: row.slug, ownerId: row.owner_id, visibility: row.visibility === "private" ? "private" : "shared" }
      : { slug, ownerId: OWNER_ID, visibility: "shared" };
  }

  function allBotAccess(): Map<string, BotAccess> {
    const rows = db.prepare("SELECT slug, owner_id, visibility FROM team_bot_access").all() as Array<{ slug: string; owner_id: string; visibility: string }>;
    return new Map(rows.map((row) => [row.slug, { slug: row.slug, ownerId: row.owner_id, visibility: row.visibility === "private" ? "private" : "shared" }]));
  }

  function setBotAccess(slug: string, access: { ownerId?: string; visibility?: BotVisibility }): BotAccess {
    const current = botAccess(slug);
    const next: BotAccess = {
      slug,
      ownerId: access.ownerId ?? current.ownerId,
      visibility: access.visibility === "private" || access.visibility === "shared" ? access.visibility : current.visibility,
    };
    db.prepare("INSERT INTO team_bot_access (slug, owner_id, visibility) VALUES (?, ?, ?) ON CONFLICT(slug) DO UPDATE SET owner_id = excluded.owner_id, visibility = excluded.visibility")
      .run(next.slug, next.ownerId, next.visibility);
    changed();
    return next;
  }

  function forgetBot(slug: string) {
    db.prepare("DELETE FROM team_bot_access WHERE slug = ?").run(slug);
    changed();
  }

  return {
    getUser,
    activeUser,
    listUsers,
    teamActive,
    verifyLogin,
    createInvite,
    listInvites,
    revokeInvite,
    openInvite,
    acceptInvite,
    updateUser,
    setPassword,
    removeUser,
    botAccess,
    allBotAccess,
    setBotAccess,
    forgetBot,
    /** Bumps on every change, so callers can cache derived views. */
    version: () => version,
    close: () => db.close(),
  };
}

export type TeamStore = ReturnType<typeof createTeamStore>;
