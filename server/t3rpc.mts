// Minimal T3 Code client (orchestration protocol 2; exercise a real runtime with npm run check:t3).
// Transport: Effect RPC over WebSocket, JSON serialization, one message per frame.
// Uses Node's built-in WebSocket (Node >= 22) and fetch; no dependencies.
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

// RPC results and stream items are T3 Code's own JSON payloads; T3Adapter models the consumed shapes.
type RpcValue = any;
type Pending = { resolve: (value: RpcValue) => void; reject: (error: unknown) => void; onChunk?: (item: RpcValue) => void };

export function loadToken(path: string): string {
  if (process.env.T3_TOKEN) return process.env.T3_TOKEN.trim();
  return readFileSync(path, "utf8").trim();
}

/** The error a call gets when T3 does not answer within the client's `timeoutMs`. */
export class T3TimeoutError extends Error {
  name = "T3TimeoutError";
}
/** A call or fetch that ran out of time: this client's own limit, or an aborted `AbortSignal.timeout`. */
export const isT3Timeout = (error: unknown) => {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "T3TimeoutError" || name === "TimeoutError";
};

export class T3Client {
  declare baseUrl: string;
  declare token: string;
  declare clientLabel: string;
  declare beforeRequest?: () => Promise<unknown>;
  /** When set, connect, `http` and `call` give up after this many milliseconds instead of waiting forever. */
  declare timeoutMs?: number;
  declare nextId: number;
  declare pending: Map<string, Pending>;
  declare ws: WebSocket;
  declare pingTimer: ReturnType<typeof setInterval>;

  constructor({ baseUrl, token, clientLabel = "bot", beforeRequest, timeoutMs }: { baseUrl: string; token: string; clientLabel?: string; beforeRequest?: () => Promise<unknown>; timeoutMs?: number }) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.token = token;
    this.clientLabel = clientLabel;
    this.beforeRequest = beforeRequest;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.pending = new Map(); // requestId -> { resolve, reject, onChunk }
  }

  async http(path: string, init: RequestInit = {}): Promise<RpcValue> {
    if (this.beforeRequest) await this.beforeRequest();
    const res = await fetch(this.baseUrl + path, {
      ...init,
      ...(this.beforeRequest ? { redirect: "error" } : {}),
      ...(this.timeoutMs && !init.signal ? { signal: AbortSignal.timeout(this.timeoutMs) } : {}),
      headers: { authorization: `Bearer ${this.token}`, ...(init.headers ?? {}) },
    });
    const text = await res.text();
    let body: RpcValue;
    try { body = JSON.parse(text); } catch { body = text; }
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} ${path}`), { body });
    return body;
  }

  async connect() {
    // Browsers cannot set Authorization on a WebSocket, so T3 mints a short-lived ticket.
    // (With the `ws` package you could instead send `Authorization: Bearer ...` on the upgrade.)
    const { ticket } = await this.http("/api/auth/websocket-ticket/rpc", { method: "POST" });
    if (this.beforeRequest) await this.beforeRequest();
    const url = new URL(this.baseUrl.replace(/^http/, "ws") + "/ws");
    url.searchParams.set("orchestrationProtocol", "2"); // required, else HTTP 426
    url.searchParams.set("wsTicket", ticket);
    url.searchParams.set("clientSurface", "web");
    this.ws = new WebSocket(url);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      // A refused or failed upgrade gives an ErrorEvent with an empty TypeError: name it, so callers can tell a T3
      // that isn't up yet (transient, nothing sent) from a real error.
      this.ws.addEventListener("error", (e) => {
        const detail = ((e as ErrorEvent).error as Error | undefined)?.message || (e as ErrorEvent).message || "";
        reject(Object.assign(new Error(`T3 socket failed to open${detail ? `: ${detail}` : ""}`), { name: "T3SocketError", code: "ECONNREFUSED" }));
      }, { once: true });
      if (this.timeoutMs) timer = setTimeout(() => { reject(new T3TimeoutError("T3 socket did not open in time")); this.ws.close(); }, this.timeoutMs);
    }).finally(() => clearTimeout(timer));
    this.ws.addEventListener("message", (ev) => this.#onMessage(ev.data));
    this.ws.addEventListener("close", (ev) => {
      clearInterval(this.pingTimer);
      for (const p of this.pending.values()) p.reject(new Error(`socket closed ${ev.code} ${ev.reason}`));
      this.pending.clear();
    });
    this.pingTimer = setInterval(() => this.#send({ _tag: "Ping" }), 10_000);
  }

  close() {
    clearInterval(this.pingTimer);
    try { this.#send({ _tag: "Eof" }); } catch {}
    this.ws?.close();
  }

  #send(msg: Record<string, unknown>) { this.ws.send(JSON.stringify(msg)); }

  #onMessage(raw: string | ArrayBuffer) {
    const data = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8"));
    for (const msg of Array.isArray(data) ? data : [data]) {
      if (msg._tag === "Pong") continue;
      // A defect can echo a request, secrets included, so only its kind is logged.
      if (msg._tag === "Defect") { console.error("[rpc defect]", typeof msg.defect === "object" && msg.defect ? msg.defect._tag ?? msg.defect.name ?? "unknown" : typeof msg.defect); continue; }
      const p = this.pending.get(String(msg.requestId));
      if (!p) continue;
      if (msg._tag === "Chunk") {
        // Server waits for an Ack before sending the next chunk of a stream.
        this.#send({ _tag: "Ack", requestId: String(msg.requestId) });
        for (const v of msg.values) p.onChunk?.(v);
      } else if (msg._tag === "Exit") {
        this.pending.delete(String(msg.requestId));
        const exit = msg.exit;
        if (exit._tag === "Success") p.resolve(exit.value);
        else p.reject(Object.assign(new Error(describeCause(exit.cause)), { cause: exit.cause }));
      }
    }
  }

  /** Unary RPC. */
  call(tag: string, payload: object = {}, timeoutMs?: number): Promise<RpcValue> {
    // A closed socket drops what is sent without an error, so the answer would never come.
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("socket not open"));
    const id = String(this.nextId++);
    const limit = timeoutMs ?? this.timeoutMs;
    return new Promise<RpcValue>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = <T,>(fn: (value: T) => void) => (value: T) => { clearTimeout(timer); fn(value); };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      if (limit && limit > 0) {
        timer = setTimeout(() => {
          // A late answer finds no pending entry and is dropped.
          this.pending.delete(id);
          reject(new T3TimeoutError(`T3 did not answer ${tag} in ${limit} ms`));
        }, limit);
      }
      try {
        this.#send({ _tag: "Request", id, tag, payload, headers: [] });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  /** Streaming RPC. Returns { done: Promise, cancel() }. */
  stream(tag: string, payload: unknown, onItem: (item: RpcValue) => void): { done: Promise<unknown>; cancel: () => void } {
    const id = String(this.nextId++);
    let cancelled = false;
    // A cancelled stream resolves with no value.
    const done = new Promise<RpcValue>((resolve: (value?: RpcValue) => void, reject) => {
      this.pending.set(id, {
        resolve,
        // A cancelled stream ends with an Exit whose cause is [{_tag:"Interrupt"}...]; treat as normal end.
        reject: (err: unknown) => (cancelled ? resolve() : reject(err)),
        onChunk: onItem,
      });
    });
    done.catch(() => {}); // callers that care should await `done`
    this.#send({ _tag: "Request", id, tag, payload, headers: [] });
    return {
      done,
      cancel: () => { cancelled = true; this.#send({ _tag: "Interrupt", requestId: id }); },
    };
  }

  dispatch(command: object, timeoutMs?: number): Promise<RpcValue> {
    return this.call("orchestration.dispatchCommand", { commandId: randomUUID(), ...command }, timeoutMs);
  }
}

/** Maintain one shared open T3Client across concurrent callers, reconnecting after close. */
export function createSharedT3Client(create: () => T3Client): () => Promise<T3Client> {
  let client: T3Client | null = null;
  let connecting: Promise<T3Client> | null = null;
  return async () => {
    if (client && client.ws?.readyState === WebSocket.OPEN) return client;
    if (!connecting) {
      const attempt = (async () => {
        const next = create();
        try {
          await next.connect();
          if (next.ws?.readyState !== WebSocket.OPEN) throw new Error("socket not open");
        } catch (error) {
          next.close();
          throw error;
        }
        next.ws.addEventListener("close", () => {
          if (client === next) client = null;
        }, { once: true });
        client = next;
        return next;
      })().finally(() => {
        if (connecting === attempt) connecting = null;
      });
      connecting = attempt;
    }
    return connecting;
  };
}

// The cause is T3's encoded Effect Cause, so its shape is checked field by field below.
function describeCause(cause: RpcValue): string {
  if (!cause) return "unknown failure";
  // Effect v4 encodes a Cause as an array of reasons: [{_tag:"Fail",error}|{_tag:"Die",defect}|{_tag:"Interrupt"}]
  if (Array.isArray(cause)) return cause.map(describeCause).join("; ");
  if (cause._tag === "Interrupt") return "interrupted";
  if (cause._tag === "Fail") return JSON.stringify(cause.error);
  if (cause._tag === "Die") return "defect: " + JSON.stringify(cause.defect);
  if (Array.isArray(cause.failures)) return cause.failures.map(describeCause).join("; ");
  return JSON.stringify(cause);
}

export { randomUUID };
