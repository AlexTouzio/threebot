#!/usr/bin/env node
// @ts-check
// A small stdio MCP server for harnesses that do not load a project's MCP config.
// It reads the Bot's own `.mcp.json` from the working directory (and, for a Bot made from a project,
// `.bot/mcp.json`, which wins on a name clash) and exposes every HTTP
// server there as `server__tool` (for example `bot__vault_list`). The gateway still sees the
// Bot's bearer, so identity is enforced exactly as usual.
//
// Antigravity can load this once from ~/.gemini/config/mcp_config.json; Pi can point at it from
// a user or project mcp.json. It never prints the bearer.
//
// One of these runs for every active Bot, so it is plain JavaScript on node:http, not TypeScript on
// fetch: Node then loads neither its TypeScript stripper nor undici. Measured on Linux (Node 24),
// that is about 50 MB of RSS per process instead of about 97 MB. Keep it dependency-free and keep
// imports to node:fs, node:path, node:http and node:https.
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";

/** @typedef {Record<string, string>} Headers */
/** @typedef {{ name: string; url: string; headers: Headers }} Server */
/** @typedef {{ name: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown>; outputSchema?: Record<string, unknown> }} Tool */
/** @typedef {{ jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: any; result?: any; error?: { code: number; message: string } }} Rpc */

const PROTOCOL = "2025-06-18";
/** A hung upstream must not hold a harness's tool call forever. */
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * The config files of the Bot folder around `start`, later ones winning. A Bot made from a project
 * keeps its own servers in `.bot/mcp.json` too, because the repo may track `.mcp.json`, which the
 * gateway then leaves alone.
 * @param {string} start
 * @returns {string[]}
 */
function findConfigs(start) {
  let current = path.resolve(start);
  for (let depth = 0; depth < 6; depth += 1) {
    // Only a Bot workspace gets the bridge. A normal T3 project with a .mcp.json is not ours.
    if (existsSync(path.join(current, ".bot", "bot.json"))) {
      const files = [path.join(current, ".mcp.json"), path.join(current, ".bot", "mcp.json")].filter((file) => existsSync(file));
      if (files.length) return files;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return [];
}

/**
 * @param {string} file
 * @returns {Server[]}
 */
function serversFromConfig(file) {
  try {
    /** @type {{ mcpServers?: Record<string, any> }} */
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return Object.entries(raw.mcpServers ?? {}).flatMap(([name, value]) => {
      if (!value || typeof value !== "object" || typeof value.url !== "string") return [];
      /** @type {Headers} */
      const headers = value.headers && typeof value.headers === "object" ? Object.fromEntries(Object.entries(value.headers).filter(([, header]) => typeof header === "string")) : {};
      return [{ name, url: value.url, headers }];
    });
  } catch {
    return [];
  }
}

/**
 * @param {string} body
 * @param {string} contentType
 * @returns {Rpc}
 */
function parseBody(body, contentType) {
  if (contentType.includes("text/event-stream")) {
    for (const line of body.split("\n")) {
      const value = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (!value) continue;
      try {
        /** @type {Rpc} */
        const parsed = JSON.parse(value);
        if (parsed.id !== undefined || parsed.result !== undefined || parsed.error !== undefined) return parsed;
      } catch { /* keep scanning */ }
    }
    throw new Error("MCP returned an empty event stream");
  }
  return JSON.parse(body);
}

/**
 * One POST over node:http(s): status, the headers this bridge reads, and the body as text.
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {string} body
 * @returns {Promise<{ status: number; contentType: string; session: string | null; text: string }>}
 */
function post(url, headers, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === "https:" ? https : target.protocol === "http:" ? http : null;
    if (!transport) return reject(new Error(`Unsupported MCP URL protocol ${target.protocol}`));
    const req = transport.request(target, {
      method: "POST",
      headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
      timeout: REQUEST_TIMEOUT_MS,
    }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const session = res.headers["mcp-session-id"];
        resolve({
          status: res.statusCode ?? 0,
          contentType: String(res.headers["content-type"] ?? ""),
          session: typeof session === "string" ? session : null,
          text: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("timeout", () => req.destroy(new Error("MCP request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

class HttpMcp {
  /** @type {string | null} */
  session = null;
  initialized = false;
  /** @param {Server} server */
  constructor(server) { this.server = server; }

  /**
   * @param {string} method
   * @param {unknown} params
   * @param {number | string | null} id
   * @returns {Promise<Rpc>}
   */
  async post(method, params, id) {
    const response = await post(this.server.url, {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": PROTOCOL,
      ...(this.session ? { "mcp-session-id": this.session } : {}),
      ...this.server.headers,
    }, JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params }));
    if (response.session) this.session = response.session;
    if (response.status < 200 || response.status >= 300) throw new Error(`${this.server.name}: HTTP ${response.status}`);
    if (!response.text.trim()) return { jsonrpc: "2.0", id, result: undefined };
    const parsed = parseBody(response.text, response.contentType);
    if (parsed.error) throw new Error(`${this.server.name}: ${parsed.error.message}`);
    return parsed;
  }

  async connect() {
    if (this.initialized) return;
    await this.post("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "threebot-bridge", version: "1.0.0" } }, 1);
    await this.post("notifications/initialized", {}, null).catch(() => {});
    this.initialized = true;
  }

  /** @returns {Promise<Tool[]>} */
  async tools() {
    await this.connect();
    /** @type {Tool[]} */
    const tools = [];
    /** @type {string | undefined} */
    let cursor;
    do {
      const response = await this.post("tools/list", cursor ? { cursor } : {}, 2);
      /** @type {{ tools?: Tool[]; nextCursor?: string } | undefined} */
      const result = response.result;
      tools.push(...(result?.tools ?? []));
      cursor = result?.nextCursor;
    } while (cursor);
    return tools;
  }

  /**
   * @param {string} name
   * @param {Record<string, unknown>} args
   */
  async call(name, args) {
    await this.connect();
    const response = await this.post("tools/call", { name, arguments: args }, 3);
    return response.result;
  }
}

/** @param {Rpc} message */
function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function main() {
  const configs = findConfigs(process.env.THREEBOT_BOT_DIR ?? process.cwd());
  const clients = new Map(configs.flatMap(serversFromConfig).map((server) => [server.name, new HttpMcp(server)]));
  let buffer = "";

  /** @param {Rpc} message */
  async function handle(message) {
    const id = message.id ?? null;
    try {
      if (message.method === "initialize") {
        write({ jsonrpc: "2.0", id, result: { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "threebot", version: "1.0.0" } } });
        return;
      }
      if (message.method === "notifications/initialized") return;
      if (message.method === "ping") {
        write({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      if (message.method === "tools/list") {
        /** @type {Tool[]} */
        const tools = [];
        for (const [server, client] of clients) {
          try {
            for (const tool of await client.tools()) tools.push({ ...tool, name: `${server}__${tool.name}`, description: `[${server}] ${tool.description ?? ""}`.trim() });
          } catch { /* a broken server must not hide the others */ }
        }
        write({ jsonrpc: "2.0", id, result: { tools } });
        return;
      }
      if (message.method === "tools/call") {
        const name = String(message.params?.name ?? "");
        const split = name.indexOf("__");
        const server = split > 0 ? name.slice(0, split) : "";
        const tool = split > 0 ? name.slice(split + 2) : "";
        const client = clients.get(server);
        if (!client || !tool) {
          write({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool ${name}` } });
          return;
        }
        const result = await client.call(tool, message.params?.arguments ?? {});
        write({ jsonrpc: "2.0", id, result });
        return;
      }
      if (id !== null) write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${message.method}` } });
    } catch (error) {
      if (id !== null) write({ jsonrpc: "2.0", id, error: { code: -32603, message: error instanceof Error ? error.message : "Bridge failed" } });
    }
  }

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        try {
          const message = JSON.parse(line);
          if (Array.isArray(message)) { for (const item of message) void handle(item); }
          else void handle(message);
        } catch { /* ignore malformed lines */ }
      }
      newline = buffer.indexOf("\n");
    }
  });
}

main();
