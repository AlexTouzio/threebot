// Team mode on the web: who is signed in, the team API, and the small rules the UI shares.
// The gateway enforces every rule here; the app only hides what a member could not use anyway.
import type { Settings } from "./types";

export type TeamRole = "admin" | "member";
export type BotVisibility = "shared" | "private";
/** The signed-in person, as /api/session reports them. The owner signs in with the app password. */
export type TeamUser = { id: string; name: string; role: TeamRole; owner: boolean };
/** Who owns a Bot the caller can see, and whether the team shares it. */
export type TeamBotAccess = { slug: string; ownerId: string; visibility: BotVisibility; ownerName: string; mine: boolean };
export type TeamPerson = { id: string; username: string; name: string; role: TeamRole; createdAt: string; disabledAt: string | null };
export type TeamInvite = { id: string; role: TeamRole; name: string | null; createdBy: string; createdAt: string; expiresAt: string; usedAt: string | null; usedBy: string | null };
export type TeamOverview = { users: TeamPerson[]; invites: TeamInvite[]; canInvite: boolean };
export type InviteCheck = { valid: true; role: TeamRole; name: string | null; expiresAt: string };

export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{1,31}$/;
export const MIN_PASSWORD_LENGTH = 10;
export const JOIN_PARAM = "join";

/** A user object from /api/session, or null when it is missing or malformed. */
export function parseTeamUser(value: unknown): TeamUser | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || !v.id || typeof v.name !== "string") return null;
  if (v.role !== "admin" && v.role !== "member") return null;
  return { id: v.id, name: v.name, role: v.role, owner: v.owner === true };
}

/** Members see a smaller app: no machine, access, vault, setup or other admin screens. */
export const isMember = (user: TeamUser | null | undefined) => user?.role === "member";
export const isAdminUser = (user: TeamUser | null | undefined) => !isMember(user);

/** The invite token in an address such as `/?join=<token>`, or null. */
export function joinTokenFromSearch(search: string): string | null {
  const token = new URLSearchParams(search).get(JOIN_PARAM)?.trim() ?? "";
  return /^[A-Za-z0-9_-]{16,128}$/.test(token) ? token : null;
}

/** The address without its invite token, for history.replaceState once the person has joined. */
export function withoutJoinParam(href: string): string {
  const url = new URL(href);
  url.searchParams.delete(JOIN_PARAM);
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The full link to send someone, from the path the gateway returns. */
export function inviteLink(path: string, origin: string): string {
  return new URL(path, origin).href;
}

/** Normalizes what someone typed as a username the way the gateway does. */
export const cleanUsername = (value: string) => value.trim().toLowerCase();
export const usernameValid = (value: string) => USERNAME_PATTERN.test(cleanUsername(value));
export const passwordValid = (value: string) => value.length >= MIN_PASSWORD_LENGTH;

/** Whether this person may change who sees a Bot. */
export function canShareBot(team: boolean, user: TeamUser | null, access: TeamBotAccess | undefined) {
  if (!team || !user) return false;
  return isAdminUser(user) || access?.mine === true;
}

/** The small badge a Bot row carries: a lock when private, the owner's name when it is someone else's. */
export function botBadge(team: boolean, access: TeamBotAccess | undefined): { private: boolean; owner: string | null } | null {
  if (!team || !access) return null;
  const owner = access.mine ? null : access.ownerName;
  if (access.visibility !== "private" && !owner) return null;
  return { private: access.visibility === "private", owner };
}

/** A JSON error from the team API, with its `code` kept for the form to explain. */
export class TeamApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function teamRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    cache: "no-store",
    headers: init.body ? { "content-type": "application/json", ...(init.headers ?? {}) } : init.headers,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new TeamApiError(typeof body?.error === "string" ? body.error : `HTTP ${res.status}`, res.status, typeof body?.code === "string" ? body.code : null);
  return body as T;
}

export const teamApi = {
  checkInvite: async (token: string): Promise<InviteCheck | null> => {
    try {
      const result = await teamRequest<Partial<InviteCheck>>(`/api/team/invite?token=${encodeURIComponent(token)}`);
      return result.valid === true && (result.role === "admin" || result.role === "member")
        ? { valid: true, role: result.role, name: typeof result.name === "string" ? result.name : null, expiresAt: String(result.expiresAt ?? "") }
        : null;
    } catch (error) {
      if (error instanceof TeamApiError && (error.status === 410 || error.status === 404)) return null;
      throw error;
    }
  },
  join: (input: { token: string; username: string; name: string; password: string }) =>
    teamRequest<{ ok: true; user: { id: string; name: string; role: TeamRole } }>("/api/team/join", { method: "POST", body: JSON.stringify(input) }),
  me: () => teamRequest<{ user: TeamUser & { username: string | null }; team: boolean }>("/api/team/me"),
  changeMyPassword: (current: string, password: string) =>
    teamRequest<{ ok: true }>("/api/team/me/password", { method: "PUT", body: JSON.stringify({ current, password }) }),
  bots: () => teamRequest<{ bots: Record<string, TeamBotAccess> }>("/api/team/bots").then((r) => r.bots ?? {}),
  setBotVisibility: (slug: string, visibility: BotVisibility) =>
    teamRequest<{ access: { slug: string; ownerId: string; visibility: BotVisibility } }>(`/api/team/bots/${encodeURIComponent(slug)}`, { method: "PUT", body: JSON.stringify({ visibility }) }),
  overview: () => teamRequest<TeamOverview>("/api/team"),
  invite: (role: TeamRole, name: string) =>
    teamRequest<{ invite: TeamInvite; token: string; path: string }>("/api/team/invites", { method: "POST", body: JSON.stringify({ role, name: name.trim() || undefined }) }),
  revokeInvite: (id: string) => teamRequest<{ ok: boolean }>(`/api/team/invites/${encodeURIComponent(id)}`, { method: "DELETE" }),
  updatePerson: (id: string, patch: { name?: string; role?: TeamRole; disabled?: boolean }) =>
    teamRequest<{ user: TeamPerson }>(`/api/team/users/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  resetPassword: (id: string, password: string) =>
    teamRequest<{ ok: true }>(`/api/team/users/${encodeURIComponent(id)}/password`, { method: "PUT", body: JSON.stringify({ password }) }),
  removePerson: (id: string) => teamRequest<{ ok: boolean }>(`/api/team/users/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

// ---------- A member's own preferences ----------
// App settings belong to the whole instance and only admins may write them. A member's appearance and
// other personal choices stay on their device instead, layered over the shared settings.

const PREFS_PREFIX = "threebot.memberPrefs.";

export function readMemberPrefs(userId: string): Partial<Settings> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PREFS_PREFIX + userId) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Partial<Settings> : {};
  } catch { return {}; }
}

export function writeMemberPrefs(userId: string, patch: Partial<Settings>): Partial<Settings> {
  const next = { ...readMemberPrefs(userId), ...patch };
  try { localStorage.setItem(PREFS_PREFIX + userId, JSON.stringify(next)); } catch { /* storage may be unavailable */ }
  return next;
}

/** The shared settings as this person sees them: a member's own preferences on top. */
export function withMemberPrefs(settings: Settings, user: TeamUser | null): Settings {
  if (!user || !isMember(user)) return settings;
  return { ...settings, ...readMemberPrefs(user.id) };
}
