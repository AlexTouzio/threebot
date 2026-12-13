// The MCP half of external memory retain: a bounded streamable-HTTP MCP client that lists a
// server's tools (so the owner can pick the save tool and its text argument) and calls one.
// Every failure is a fixed message: a server is remote input and its words never reach a log or a page.
export type RetainToolArgument = { name: string; type: string; required: boolean };
export type RetainTool = { name: string; description: string; arguments: RetainToolArgument[] };
export type RetainMapping = { tool: string; textArgument: string };
export type RetainRequest = { endpoint: string; headers: Record<string, string>; timeoutMs: number; fetchImpl: typeof fetch };

const PROTOCOL_VERSION = "2025-03-26";
const PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);
const CLIENT = { name: "threebot-memory-retain", version: "1.0.0" };
const MAX_RESPONSE_BYTES = 1 << 20;

export class McpRetainError extends Error {
  declare code: "network" | "timeout" | "http" | "protocol" | "rpc";
  constructor(code: McpRetainError["code"], message: string) {
    super(message);
    this.name = "McpRetainError";
    this.code = code;
  }
}

const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);

/** One server's tools, with the shape a picker needs; a tool without a name is skipped. */
export function retainToolsFromList(result: unknown): RetainTool[] {
  if (!object(result) || !Array.isArray(result.tools)) throw new McpRetainError("protocol", "The MCP server didn't list its tools.");
  const tools: RetainTool[] = [];
  for (const entry of result.tools) {
    if (!object(entry) || typeof entry.name !== "string" || !entry.name) continue;
    const schema = object(entry.inputSchema) ? entry.inputSchema : {};
    const properties = object(schema.properties) ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required.filter((name: unknown): name is string => typeof name === "string") : []);
    tools.push({
      name: entry.name,
      description: typeof entry.description === "string" ? entry.description.slice(0, 300) : "",
      arguments: Object.entries(properties).map(([name, property]) => ({
        name,
        type: object(property) && typeof property.type === "string" ? property.type : "string",
        required: required.has(name),
      })),
    });
  }
  return tools;
}

/**
 * The tool a save call most likely needs, from the server's own list: a name that says "save",
 * preferring a required string argument whose name says "text". `null` when nothing fits, so the
 * owner picks by hand rather than Threebot guessing wrong.
 */
export function suggestRetainMapping(tools: readonly RetainTool[]): RetainMapping | null {
  const score = (tool: RetainTool) => {
    const name = tool.name.toLowerCase();
    let value = 0;
    if (/^(?:retain|remember|save|store|write|add|create|memory|memories)/.test(name)) value += 4;
    if (/retain|remember|save|store|write|memory|memories|add|create/.test(name)) value += 2;
    if (/search|recall|query|find|get|list|read/.test(name)) value -= 3;
    const text = pickTextArgument(tool);
    if (text) value += 2;
    return value;
  };
  const best = [...tools].sort((left, right) => score(right) - score(left))[0];
  if (!best || score(best) <= 0) return null;
  const textArgument = pickTextArgument(best);
  return textArgument ? { tool: best.name, textArgument } : null;
}

/** `content`/`text`/`memory` first, then any required string argument. */
export function pickTextArgument(tool: RetainTool): string | null {
  const preferred = ["content", "text", "memory", "memories", "data", "fact", "body", "message"];
  const strings = tool.arguments.filter((argument) => argument.type === "string" || argument.type === "object");
  for (const name of preferred) {
    const found = strings.find((argument) => argument.name.toLowerCase() === name);
    if (found) return found.name;
  }
  return strings.find((argument) => argument.required)?.name ?? strings[0]?.name ?? null;
}

/** Read a JSON or SSE reply only up to the matching JSON-RPC response. */
async function readReply(response: Response, id: number): Promise<unknown> {
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!["application/json", "text/event-stream"].includes(type ?? "") || !response.body) {
    await response.body?.cancel();
    throw new McpRetainError("protocol", "The MCP server sent an answer that isn't MCP JSON-RPC.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "", bytes = 0, event: string[] = [];
  const pick = (payload: unknown): { found: true; value: unknown } | { found: false } => {
    for (const message of Array.isArray(payload) ? payload : [payload]) {
      if (!object(message) || message.id !== id || "method" in message) continue;
      if (message.jsonrpc !== "2.0" || ("result" in message) === ("error" in message)) throw new McpRetainError("protocol", "The MCP server sent an answer that isn't MCP JSON-RPC.");
      if ("error" in message) throw new McpRetainError("rpc", "The MCP server refused the request.");
      return { found: true, value: message.result };
    }
    return { found: false };
  };
  const events = (final = false): { found: true; value: unknown } | { found: false } => {
    for (;;) {
      const index = buffer.search(/[\r\n]/);
      let line: string;
      if (index < 0) {
        // A stream may close without the blank line that ends its last event.
        if (!final) return { found: false };
        line = buffer;
        buffer = "";
      } else {
        const length = buffer[index] === "\r" && buffer[index + 1] === "\n" ? 2 : 1;
        line = buffer.slice(0, index);
        buffer = buffer.slice(index + length);
      }
      if (!line) {
        if (!event.length) {
          if (final && !buffer) return { found: false };
          continue;
        }
        let payload: unknown;
        try { payload = JSON.parse(event.join("\n")); } catch { throw new McpRetainError("protocol", "The MCP server sent an answer that isn't MCP JSON-RPC."); }
        const result = pick(payload);
        event = [];
        if (result.found) return result;
        if (final && !buffer) return { found: false };
        continue;
      }
      if (line === "data" || line.startsWith("data:")) event.push(line === "data" ? "" : line.slice(5).replace(/^ /, ""));
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        if (type === "text/event-stream") {
          const result = events(true);
          if (result.found) return result.value;
          throw new McpRetainError("protocol", "The MCP server didn't answer the request.");
        }
        let payload: unknown;
        try { payload = JSON.parse(buffer); } catch { throw new McpRetainError("protocol", "The MCP server sent an answer that isn't MCP JSON-RPC."); }
        const result = pick(payload);
        if (result.found) return result.value;
        throw new McpRetainError("protocol", "The MCP server didn't answer the request.");
      }
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new McpRetainError("protocol", "The MCP server's answer was too large.");
      buffer += decoder.decode(value, { stream: true });
      if (type === "text/event-stream") { const result = events(); if (result.found) return result.value; }
    }
  } catch (error) {
    if (error instanceof McpRetainError) throw error;
    throw new McpRetainError("protocol", "The MCP server's answer wasn't valid UTF-8 or MCP JSON-RPC.");
  } finally { await reader.cancel().catch(() => {}); }
}

/** initialize + notifications/initialized, then one caller-provided request; the session is closed after. */
async function withSession<T>(request: RetainRequest, work: (send: (method: string, params: unknown) => Promise<unknown>) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, request.timeoutMs);
  let session: string | undefined, version: string | undefined, nextId = 0;
  const headers = () => ({
    ...request.headers,
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...(session ? { "mcp-session-id": session } : {}),
    ...(version ? { "mcp-protocol-version": version } : {}),
  });
  async function send(method: string, params: unknown, notification = false): Promise<unknown> {
    const id = notification ? undefined : ++nextId;
    let response: Response;
    try {
      response = await request.fetchImpl(request.endpoint, {
        method: "POST", redirect: "error", signal: controller.signal, headers: headers(),
        body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id }), method, ...(params === undefined ? {} : { params }) }),
      });
    } catch {
      if (timedOut) throw new McpRetainError("timeout", "The MCP server didn't answer in time.");
      throw new McpRetainError("network", "Couldn't reach the MCP server.");
    }
    if (notification) {
      await response.body?.cancel();
      if (![200, 202, 204].includes(response.status)) throw new McpRetainError("http", `The MCP server answered HTTP ${response.status}.`);
      return undefined;
    }
    if (response.status === 401 || response.status === 403) { await response.body?.cancel(); throw new McpRetainError("http", "The MCP server needs a sign-in."); }
    if (response.status !== 200) { await response.body?.cancel(); throw new McpRetainError("http", `The MCP server answered HTTP ${response.status}.`); }
    let value: unknown;
    try { value = await readReply(response, id!); } catch (error) {
      if (timedOut) throw new McpRetainError("timeout", "The MCP server didn't answer in time.");
      throw error;
    }
    if (method === "initialize") {
      const assigned = response.headers.get("mcp-session-id");
      if (assigned && /^[\x21-\x7e]{1,4096}$/.test(assigned)) session = assigned;
      const reported = object(value) && typeof value.protocolVersion === "string" ? value.protocolVersion : "";
      version = PROTOCOL_VERSIONS.has(reported) ? reported : PROTOCOL_VERSION;
    }
    return value;
  }
  try {
    await send("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT });
    await send("notifications/initialized", undefined, true);
    return await work((method, params) => send(method, params));
  } finally {
    clearTimeout(timer);
    if (session) {
      await request.fetchImpl(request.endpoint, { method: "DELETE", redirect: "error", headers: headers(), signal: AbortSignal.timeout(Math.min(2_000, request.timeoutMs)) })
        .then((response) => response.body?.cancel()).catch(() => {});
    }
  }
}

/** The server's tools, for the picker and the suggested mapping. */
export async function listRetainTools(request: RetainRequest): Promise<RetainTool[]> {
  return withSession(request, async (send) => retainToolsFromList(await send("tools/list", {})));
}

/** Call the save tool once. Resolves when the server accepted the call, whatever it answered with. */
export async function callRetainTool(request: RetainRequest, tool: string, args: Record<string, string>): Promise<void> {
  await withSession(request, async (send) => {
    const result = await send("tools/call", { name: tool, arguments: args });
    if (object(result) && result.isError === true) throw new McpRetainError("rpc", "The MCP server reported the save as failed.");
  });
}
