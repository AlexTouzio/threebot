// A fetch for the two external-memory transports that resolves the host once, refuses addresses a
// memory service can never legitimately live at, and connects to the address it checked — so a name
// that resolves public first and private a moment later (DNS rebinding) never reaches the network.
// Redirects are errors, like the MCP client's own requests.
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";

/** Cloud metadata services, by name and by the address they answer on. */
const METADATA = new Set(["metadata.google.internal", "metadata.goog", "fd00:ec2::254", "100.100.100.200", "169.254.170.2"]);

const isLoopback = (address: string) => address === "::1" || /^127\./.test(address) || /^::ffff:127\./i.test(address);
const isPrivate = (address: string) => /^10\./.test(address) || /^192\.168\./.test(address) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(address)
  || /^f[cd][0-9a-f]{2}:/i.test(address) || /^::ffff:(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./i.test(address);
const isLinkLocal = (address: string) => /^169\.254\./.test(address) || /^fe80:/i.test(address) || /^::ffff:169\.254\./i.test(address) || /^ff02::/i.test(address);
const isUniqueLocalMetadata = (address: string) => address.toLowerCase() === "fd00:ec2::254";

/** An address external memory may connect to at all. Link-local and metadata never; private only when named as such. */
export function blockedAddress(address: string): boolean {
  const value = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (METADATA.has(value) || isUniqueLocalMetadata(value)) return true;
  if (isLinkLocal(value)) return true;
  return false;
}

/** A host name that must resolve to public addresses only. Link-local and metadata never. */
export function blockedResolvedAddress(address: string): boolean {
  const value = address.toLowerCase();
  if (blockedAddress(value)) return true;
  return isLoopback(value) || isPrivate(value);
}

type Pinned = { address: string; family: number };

/** The address to connect to, checked first. Throws a fixed message, never the address. */
export async function pinAddress(url: URL): Promise<Pinned> {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIP(host)) {
    if (blockedAddress(host)) throw new Error("That address is a link-local or metadata endpoint.");
    return { address: host, family: net.isIP(host) };
  }
  let addresses: { address: string; family: number }[];
  try {
    addresses = await dnsLookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error("Couldn't resolve that address.");
  }
  if (!addresses.length) throw new Error("Couldn't resolve that address.");
  // `localhost` is this machine by definition; any other name must stay on the public internet.
  const loopbackName = host === "localhost";
  if (addresses.some((entry) => blockedResolvedAddress(entry.address) && !(loopbackName && isLoopback(entry.address)))) {
    throw new Error("That address resolves to a private or link-local network.");
  }
  const chosen = addresses.find((entry) => entry.family === 4) ?? addresses[0];
  return { address: chosen.address, family: chosen.family };
}

const NO_BODY_STATUS = new Set([101, 204, 205, 304]);

/** A fetch-shaped call over node:http(s) that pins the checked address and refuses redirects. */
export async function pinnedFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
  if (!/^https?:$/.test(url.protocol)) throw new Error("Only http:// and https:// endpoints are supported.");
  const bareHost = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (url.protocol === "http:" && !(bareHost === "localhost" || isLoopback(bareHost))) throw new Error("Plain http is only for an endpoint on this machine.");
  const pinned = await pinAddress(url);
  const headers: Record<string, string> = {};
  new Headers(init.headers ?? {}).forEach((value, name) => { headers[name] = value; });
  const body = typeof init.body === "string" ? init.body : undefined;
  const isHttps = url.protocol === "https:";
  return await new Promise<Response>((resolve, reject) => {
    const request = (isHttps ? https : http).request({
      method: (init.method ?? "GET").toUpperCase(),
      hostname: url.hostname.replace(/^\[|\]$/g, ""),
      servername: isHttps ? url.hostname.replace(/^\[|\]$/g, "") : undefined,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      headers: { ...headers, ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }) },
      // Resolve through the pin, so the socket cannot land somewhere else than the check did.
      lookup: (_hostname, options, callback) => {
        // Node asks for every address when it picks a family itself (happy eyeballs).
        if ((options as { all?: boolean } | undefined)?.all) (callback as unknown as (error: null, addresses: Pinned[]) => void)(null, [pinned]);
        else callback(null, pinned.address, pinned.family);
      },
      signal: init.signal ?? undefined,
      "timeout": undefined,
    }, (response) => {
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (Array.isArray(value)) responseHeaders.set(name, value.join(", "));
        else if (typeof value === "string") responseHeaders.set(name, value);
      }
      const status = response.statusCode ?? 502;
      if (NO_BODY_STATUS.has(status)) {
        response.resume();
        resolve(new Response(null, { status, ...(response.statusMessage ? { statusText: response.statusMessage } : {}), headers: responseHeaders }));
        return;
      }
      resolve(new Response(Readable.toWeb(response) as ReadableStream, { status, ...(response.statusMessage ? { statusText: response.statusMessage } : {}), headers: responseHeaders }));
    });
    request.on("error", (error) => reject(error));
    if (body !== undefined) request.write(body);
    request.end();
  });
}
