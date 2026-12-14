// Gateway authentication, session cookies, Cloudflare Access, Tailnet listener lifecycle,
// exponential login backoff limiter, and THREEBOT_TRUST_LOCAL helpers.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import http, { type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { accessTokenFrom, createAccessVerifier } from "./access.mts";
import {
  createLoginLimiter,
  isDirectLocalRequest,
  isTrustedLocalRequest,
  trustLocalEnabled,
  type LoginLimiter,
} from "./auth-limiter.mts";
import { exposureConfig, onTailnet, tailnetUserAllowed } from "./exposure.mts";
import { createAccessStore, createRemoteAccess, createTailscale, remoteAppOrigin } from "./remote-access.mts";
import { allowedOrigins } from "./request-origin.mts";
import { safeEqual } from "./safe-equal.mts";
import { OWNER_ACTOR, type Actor } from "./team-access.mts";
import type { TeamStore } from "./team-store.mts";

export { createLoginLimiter, isDirectLocalRequest, isTrustedLocalRequest, trustLocalEnabled };

export const COOKIE = "bot_session";

export function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k) out[k] = decodeURIComponent(rest.join("="));
  }
  return out;
}

export function isHttps(req: IncomingMessage): boolean {
  return req.headers["x-forwarded-proto"] === "https";
}

export interface GatewayAuthOptions {
  appDir: string;
  dataRoot: string;
  localPort: number;
  envPassword: string;
  appUrl: string;
  secondaryProfile: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  onSessionRotated?: () => void;
  /** Team mode: people who sign in with their own username. Without it, only the owner exists. */
  team?: TeamStore;
}

export async function createGatewayAuth({
  appDir,
  dataRoot,
  localPort,
  envPassword,
  appUrl,
  secondaryProfile,
  env = process.env,
  onSessionRotated,
  team,
}: GatewayAuthOptions) {
  const secretPath = path.join(appDir, "session-secret");
  if (!existsSync(secretPath)) await fs.writeFile(secretPath, randomBytes(32).toString("hex"), { mode: 0o600 });
  let sessionSecret = readFileSync(secretPath, "utf8").trim();

  function sign(value: string) {
    return createHmac("sha256", sessionSecret).update(value).digest("hex");
  }

  function makeSession() {
    const exp = Date.now() + 30 * 24 * 3600 * 1000;
    const v = `v1.${exp}`;
    return `${v}.${sign(v)}`;
  }

  /** The owner's session: exactly `v1.<expiry>.<sig>`. Member sessions never pass here. */
  function validSession(raw: string | undefined) {
    if (!raw) return false;
    const parts = raw.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return false;
    const v = `${parts[0]}.${parts[1]}`;
    if (!safeEqual(parts[2], sign(v))) return false;
    return Number(parts[1]) > Date.now();
  }

  // ---------- Team mode: member sessions ----------
  // `m1.<expiry>.<userId>.<sig>`, signed under its own prefix so it can never be read as an owner session.
  function makeMemberSession(userId: string) {
    const exp = Date.now() + 30 * 24 * 3600 * 1000;
    const v = `m1.${exp}.${userId}`;
    return `${v}.${sign(`member.${v}`)}`;
  }

  function memberIdFromSession(raw: string | undefined): string | null {
    if (!raw?.startsWith("m1.")) return null;
    const parts = raw.split(".");
    if (parts.length !== 4 || !/^[0-9a-f-]{36}$/.test(parts[2])) return null;
    const v = parts.slice(0, 3).join(".");
    if (!safeEqual(parts[3], sign(`member.${v}`))) return null;
    return Number(parts[1]) > Date.now() ? parts[2] : null;
  }

  function memberActor(raw: string | undefined): Actor | null {
    const id = team ? memberIdFromSession(raw) : null;
    const user = id ? team!.activeUser(id) : null;
    return user ? { id: user.id, name: user.name, role: user.role, owner: false } : null;
  }

  /** A new password signs everyone out: sessions from before it stop working. */
  async function rotateSessionSecret() {
    sessionSecret = randomBytes(32).toString("hex");
    await fs.writeFile(secretPath, sessionSecret, { mode: 0o600 });
    onSessionRotated?.();
  }

  async function reloadSessionSecret() {
    sessionSecret = (await fs.readFile(secretPath, "utf8")).trim();
    onSessionRotated?.();
  }

  // Requests that came through Cloudflare Access with a valid token for an allowed email skip the password.
  const accessEmails = (env.CF_ACCESS_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  const verifyAccess = createAccessVerifier({
    teamDomain: env.CF_ACCESS_TEAM_DOMAIN,
    aud: env.CF_ACCESS_AUD,
    emails: accessEmails,
  });

  const originPolicy = { allowed: allowedOrigins(env as NodeJS.ProcessEnv), allowLoopback: !verifyAccess && !secondaryProfile };
  const exposure = exposureConfig(env as NodeJS.ProcessEnv);
  // TAILNET_PORT=0 with TAILNET_USERS takes any free port, as PORT=0 does; the startup line prints it.
  const envTailnet = exposure.tailnetPort > 0 || (env.TAILNET_PORT === "0" && exposure.tailnetUsers.size > 0);
  const loginLimiter: LoginLimiter = createLoginLimiter();

  let mainServer: http.Server | null = null;
  let tailnetServer: http.Server | null = null;

  // Open WebSockets outlive the cookie or listener that let them in, so access changes close them.
  // Upgrade requests arrive on the server's TCP sockets, so these are net.Sockets (closeTailnet reads localPort).
  const upgraded = new Set<Socket>();
  function dropUpgraded(match: (socket: Socket) => boolean = () => true) {
    for (const socket of upgraded) if (match(socket)) socket.destroy();
  }

  async function openTailnet(port: number, users: string[]) {
    // This port trusts the Tailscale-User-Login header, so only a local `tailscale serve` may reach it.
    if (!users.length) throw new Error("The Tailscale listener needs at least one allowed user");
    exposure.tailnetUsers = new Set(users.map((user) => String(user).toLowerCase()));
    if (tailnetServer && exposure.tailnetPort === port) return;
    await closeTailnet();
    const listener = http.createServer((req, res) => mainServer?.emit("request", req, res));
    listener.on("upgrade", (req, socket, head) => mainServer?.emit("upgrade", req, socket, head));
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(port, "127.0.0.1", resolve);
    });
    tailnetServer = listener;
    exposure.tailnetPort = (listener.address() as AddressInfo).port;
    console.log(`tailnet listener on 127.0.0.1:${exposure.tailnetPort}`);
  }

  async function closeTailnet() {
    const listener = tailnetServer;
    const port = exposure.tailnetPort;
    tailnetServer = null;
    exposure.tailnetPort = 0;
    if (!listener) return;
    // closeAllConnections leaves upgraded sockets alone, and close() waits for them.
    dropUpgraded((socket) => socket.localPort === port);
    await new Promise<void>((resolve) => {
      listener.close(() => resolve());
      listener.closeAllConnections?.();
    });
  }

  const tailscale = createTailscale();
  const remoteAccess = createRemoteAccess({
    store: createAccessStore(path.join(appDir, "access.json")),
    home: dataRoot,
    localPort,
    urlFile: path.join(appDir, "tunnel-url"),
    exposure,
    envPassword,
    envTailnet,
    openTailnet,
    closeTailnet,
    tailscale,
  });

  const cloudflareAccess = verifyAccess
    ? { emails: accessEmails, url: exposure.landingOnly ? null : remoteAppOrigin(appUrl) }
    : null;
  const accessStatus = async () => ({
    ...(await remoteAccess.status()),
    cloudflareAccess,
    landingOnly: exposure.landingOnly,
    localOnly: secondaryProfile,
  });

  const passwordRequired = async () => Boolean(envPassword) || (await remoteAccess.hasPassword());
  async function passwordMatches(password: string) {
    if (envPassword) return safeEqual(password, envPassword);
    return remoteAccess.verify(password);
  }

  const publicPortClosed = (req: IncomingMessage) => exposure.landingOnly && !onTailnet(req, exposure);

  async function ownerAuthed(req: IncomingMessage) {
    // Tailscale identity is the only way in on this port, and it counts nowhere else.
    if (onTailnet(req, exposure)) return tailnetUserAllowed(req, exposure);
    // Explicit THREEBOT_TRUST_LOCAL opt-in: only unproxied direct loopback requests with a loopback Host.
    if (isTrustedLocalRequest(req, { env })) return true;
    const jar = cookies(req);
    if (verifyAccess) {
      const accessToken = accessTokenFrom(req, jar);
      if (accessToken && (await verifyAccess(accessToken))) return true;
    }
    if (await passwordRequired()) return validSession(jar[COOKIE]);
    // No password: Cloudflare Access is the only way in. Without Access configured either, it's an open dev setup.
    // With a team, an open setup would make every visitor the owner: only this machine counts then.
    if (!verifyAccess && team?.teamActive()) return isDirectLocalRequest(req);
    return !verifyAccess;
  }

  /** Who is asking: a team member (by their session), the owner (any owner sign-in), or nobody. */
  async function identify(req: IncomingMessage): Promise<Actor | null> {
    if (!onTailnet(req, exposure)) {
      const member = memberActor(cookies(req)[COOKIE]);
      if (member) return member;
    }
    return (await ownerAuthed(req)) ? OWNER_ACTOR : null;
  }

  async function authed(req: IncomingMessage) {
    return Boolean(await identify(req));
  }

  /** Stable non-secret identifier for the authenticated browser/user session (e.g. OAuth PKCE callback binding). */
  function sessionIdFromRequest(req: IncomingMessage): string | null {
    if (onTailnet(req, exposure)) {
      const user = String(req.headers["tailscale-user-login"] ?? "").trim().toLowerCase();
      return user ? `tailnet:${user}` : null;
    }
    const jar = cookies(req);
    if (jar[COOKIE] && (validSession(jar[COOKIE]) || memberIdFromSession(jar[COOKIE]))) {
      return `session:${createHash("sha256").update(jar[COOKIE]).digest("hex").slice(0, 24)}`;
    }
    const accessToken = accessTokenFrom(req, jar);
    const tokenValue = Array.isArray(accessToken) ? accessToken[0] : accessToken;
    if (tokenValue) {
      return `access:${createHash("sha256").update(tokenValue).digest("hex").slice(0, 24)}`;
    }
    return null;
  }

  return {
    cookieName: COOKIE,
    secretPath,
    sign,
    makeSession,
    validSession,
    makeMemberSession,
    identify,
    team: team ?? null,
    sessionIdFromRequest,
    rotateSessionSecret,
    reloadSessionSecret,
    loginLimiter,
    verifyAccess,
    hasAccess: Boolean(verifyAccess),
    accessEmails,
    cloudflareAccess,
    originPolicy,
    exposure,
    envTailnet,
    publicPortClosed,
    upgraded,
    dropUpgraded,
    openTailnet,
    closeTailnet,
    tailscale,
    remoteAccess,
    accessStatus,
    passwordRequired,
    passwordMatches,
    authed,
    isTrustedLocal: (req: IncomingMessage) => isTrustedLocalRequest(req, { env }),
    attachServer(server: http.Server) {
      mainServer = server;
    },
    async bootTailnet() {
      if (envTailnet) {
        if (!exposure.tailnetUsers.size) throw new Error("TAILNET_PORT needs TAILNET_USERS");
        await openTailnet(exposure.tailnetPort, [...exposure.tailnetUsers]);
      }
    },
  };
}

export type GatewayAuth = Awaited<ReturnType<typeof createGatewayAuth>>;
