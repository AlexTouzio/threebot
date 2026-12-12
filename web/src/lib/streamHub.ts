import type { StreamHandle } from "./t3";

/** What a hub needs from a transport: a hook run after each (re)connect. `T3Client` has it. */
export type StreamClient = { onReconnect(fn: () => void): () => void };

export type StreamEntry<T> = {
  readonly key: string;
  readonly client: StreamClient;
  /** Per-subscription state its owner keeps beside the stream (bounded, quiet, ...). */
  data: T;
  refs: number;
  handle: StreamHandle;
  /** How many times the wire stream was opened, the first time included. */
  opens: number;
};

export type StreamSpec<T> = {
  client: StreamClient;
  data: T;
  /** Opens the wire stream. Called on first retain, on reopen, and after a reconnect left it dead. */
  open: (entry: StreamEntry<T>) => StreamHandle;
  /** Reopen a dead stream when its transport reconnects. Off where the caller resubscribes itself. */
  reconnect?: boolean;
  /** Runs after every reconnect of the transport, once the stream is live again. */
  reconnected?: (entry: StreamEntry<T>) => void;
};

export type StreamLease<T> = { entry: StreamEntry<T>; fresh: boolean; release: () => void };

const IDLE: StreamHandle = { cancel() {}, done: Promise.resolve(), live: () => false };
const live = (handle: StreamHandle) => typeof handle.live === "function" && handle.live();

/**
 * One wire stream per key, however many views hold it. The last release cancels it, so nothing idle
 * stays subscribed; a transport gets one reconnect hook while it carries any of the hub's streams.
 */
export function createStreamHub<T = undefined>() {
  const entries = new Map<string, StreamEntry<T>>();
  const specs = new WeakMap<StreamEntry<T>, StreamSpec<T>>();
  const hooks = new Map<StreamClient, { off: () => void; keys: Set<string> }>();
  let opened = 0;

  const start = (entry: StreamEntry<T>) => {
    opened++;
    entry.opens++;
    entry.handle = specs.get(entry)!.open(entry);
    return entry.handle;
  };
  const reconnected = (client: StreamClient) => {
    const hook = hooks.get(client);
    if (!hook) return;
    for (const key of [...hook.keys]) {
      const entry = entries.get(key);
      const spec = entry && specs.get(entry);
      if (!entry || !spec) continue;
      // A stream queued before the socket opened was sent on the new one: it is live, don't open it twice.
      if (spec.reconnect !== false && !live(entry.handle)) { entry.handle.cancel(); start(entry); }
      spec.reconnected?.(entry);
    }
  };
  const attach = (entry: StreamEntry<T>) => {
    let hook = hooks.get(entry.client);
    if (!hook) {
      const created = { off: () => {}, keys: new Set<string>() };
      hooks.set(entry.client, created);
      created.off = entry.client.onReconnect(() => reconnected(entry.client));
      hook = created;
    }
    hook.keys.add(entry.key);
  };
  const detach = (entry: StreamEntry<T>) => {
    const hook = hooks.get(entry.client);
    if (!hook) return;
    hook.keys.delete(entry.key);
    if (!hook.keys.size) { hooks.delete(entry.client); hook.off(); }
  };
  const remove = (entry: StreamEntry<T>) => {
    if (entries.get(entry.key) !== entry) return;
    entries.delete(entry.key);
    detach(entry);
    entry.handle.cancel();
  };

  return {
    /** Hold the key's stream, opening it if nobody does yet. Release is idempotent and never frees a replacement. */
    retain(key: string, spec: StreamSpec<T>): StreamLease<T> {
      let entry = entries.get(key);
      const fresh = !entry;
      if (entry) entry.refs++;
      else {
        const created: StreamEntry<T> = { key, client: spec.client, data: spec.data, refs: 1, handle: IDLE, opens: 0 };
        entry = created;
        specs.set(created, spec);
        entries.set(key, created);
        // A caller that resubscribes on its own needs no hook: an idle transport keeps none.
        if (spec.reconnect !== false || spec.reconnected) attach(created);
        try { start(created); } catch (error) { remove(created); throw error; }
      }
      const mine = entry;
      let released = false;
      return {
        entry: mine,
        fresh,
        release: () => {
          if (released) return;
          released = true;
          if (entries.get(key) !== mine) return;
          if (--mine.refs <= 0) remove(mine);
        },
      };
    },
    get: (key: string) => entries.get(key),
    has: (key: string) => entries.has(key),
    /** Replace the key's stream with a new one (a retry, or new parameters in its data). */
    reopen(key: string) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      entry.handle.cancel();
      return start(entry);
    },
    /** Reopen every held stream that is no longer live, optionally only some keys. */
    reopenDead(filter: (key: string) => boolean = () => true) {
      for (const entry of [...entries.values()]) if (filter(entry.key) && !live(entry.handle)) { entry.handle.cancel(); start(entry); }
    },
    /** Forget a key at once, whoever holds it: their releases become no-ops. */
    drop(key: string) {
      const entry = entries.get(key);
      if (entry) remove(entry);
    },
    keys: () => [...entries.keys()],
    get size() { return entries.size; },
    /** For tests and diagnostics: held streams, wire opens so far, transports with a reconnect hook. */
    stats: () => ({ active: entries.size, opened, reconnectHooks: hooks.size }),
  };
}

export type StreamHub<T = undefined> = ReturnType<typeof createStreamHub<T>>;
