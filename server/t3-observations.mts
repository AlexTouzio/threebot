// Per-client coalescing and shared live observations for push and routine history.
import { withTimeout } from "./timeout.mts";

export type StreamHandleLike = {
  done: Promise<unknown>;
  cancel: () => void;
};

export type StreamClientLike = {
  stream: (tag: string, payload: unknown, onItem: (item: any) => void) => StreamHandleLike;
};

export type RpcCallClientLike = {
  call: (tag: string, payload: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
};

export type ObservationClientLike = StreamClientLike & Partial<RpcCallClientLike> & {
  ws?: { readyState?: number };
};

/**
 * A project-only enrichment snapshot carries `resolvedRepositoryIdentityRoots` and no threads.
 * It updates repository roots, not the thread roster (matches `push.mts`, `routine-history.mts`,
 * and `web/src/lib/threadFamily.ts`).
 */
export function isProjectEnrichmentSnapshot(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const candidate = event as {
    kind?: unknown;
    resolvedRepositoryIdentityRoots?: unknown;
    snapshot?: { threads?: unknown[]; archivedThreads?: unknown[] } | null;
  };
  return candidate.kind === "snapshot"
    && candidate.resolvedRepositoryIdentityRoots !== undefined
    && !candidate.snapshot?.threads?.length
    && !candidate.snapshot?.archivedThreads?.length;
}

type InFlightEntry<T> = {
  promise: Promise<T>;
  timeoutMs: number;
  waiters: number;
};

/**
 * Coalesce concurrent identical in-flight reads scoped by client instance.
 * - Keyed by `WeakMap<client, Map<key, entry>>`: distinct machines, older/newer T3 hosts,
 *   invalidated clients and reconnected sockets never share entries.
 * - Zero cross-request caching: each entry is removed as soon as the read settles or every
 *   active waiter has timed out.
 */
export function createInFlightCoalescer() {
  const byClient = new WeakMap<object, Map<string, InFlightEntry<unknown>>>();

  function mapFor(client: object): Map<string, InFlightEntry<unknown>> {
    let map = byClient.get(client);
    if (!map) {
      map = new Map();
      byClient.set(client, map);
    }
    return map;
  }

  function run<T>({
    client,
    key,
    timeoutMs = 15_000,
    timeoutMessage = "T3 timed out",
    fresh = false,
    load,
  }: {
    client: object;
    key: string;
    timeoutMs?: number;
    timeoutMessage?: string;
    fresh?: boolean;
    load: (effectiveTimeoutMs: number) => Promise<T>;
  }): Promise<T> {
    if (fresh) {
      return withTimeout(
        Promise.resolve().then(() => load(timeoutMs)),
        timeoutMs,
        timeoutMessage,
      );
    }
    const map = mapFor(client);
    const existing = map.get(key) as InFlightEntry<T> | undefined;
    // Never let a shorter-timeout in-flight read prematurely abort a caller with a larger timeout.
    let entry: InFlightEntry<T>;
    if (existing && existing.timeoutMs >= timeoutMs) {
      entry = existing;
    } else {
      const created: InFlightEntry<T> = {
        promise: Promise.resolve() as Promise<T>,
        timeoutMs,
        waiters: 0,
      };
      let raw: Promise<T>;
      try {
        raw = load(timeoutMs);
      } catch (error) {
        raw = Promise.reject(error);
      }
      const cleanup = () => {
        if (map.get(key) === created) map.delete(key);
      };
      created.promise = raw.finally(cleanup);
      // Avoid unhandled rejections if every waiter times out before `raw` settles.
      created.promise.catch(() => {});
      map.set(key, created);
      entry = created;
    }
    entry.waiters += 1;
    const bounded = withTimeout(entry.promise, timeoutMs, timeoutMessage);
    return bounded.finally(() => {
      entry.waiters -= 1;
      if (entry.waiters <= 0 && map.get(key) === entry) {
        map.delete(key);
      }
    });
  }

  function clear(client?: object) {
    if (client) byClient.delete(client);
  }

  return { run, clear };
}

export type InFlightCoalescer = ReturnType<typeof createInFlightCoalescer>;

type ChannelSubscriber = {
  onItem: (item: any) => void;
  active: boolean;
  /** False while a late joiner is waiting for its microtask replay + buffered live events. */
  ready: boolean;
  buffered: unknown[];
  resolveDone: (value?: unknown) => void;
  rejectDone: (error: unknown) => void;
};

function isClientOpen(client: ObservationClientLike | null): boolean {
  if (!client) return false;
  if (client.ws && typeof client.ws.readyState === "number") {
    return client.ws.readyState === WebSocket.OPEN;
  }
  return true;
}

function createSharedChannel({
  connect,
  tag,
  payload,
  tracker,
}: {
  connect: () => Promise<ObservationClientLike>;
  tag: string;
  payload: Record<string, unknown>;
  tracker: {
    reset: () => void;
    apply: (event: unknown) => void;
    canReplay: () => boolean;
    hasSeenAuthoritative: () => boolean;
    buildReplay: () => unknown;
  };
}) {
  let generation = 0;
  let connecting = false;
  let upstream: StreamHandleLike | null = null;
  let upstreamClient: ObservationClientLike | null = null;
  const subscribers = new Set<ChannelSubscriber>();
  const directCancels = new Set<() => void>();

  function teardown(gen: number, failed: boolean, error: unknown) {
    if (gen !== generation) return;
    generation += 1;
    connecting = false;
    const oldUpstream = upstream;
    upstream = null;
    upstreamClient = null;
    tracker.reset();
    const list = [...subscribers];
    subscribers.clear();
    for (const sub of list) {
      sub.active = false;
      sub.buffered.length = 0;
      if (failed) sub.rejectDone(error);
      else sub.resolveDone();
    }
    try { oldUpstream?.cancel(); } catch {}
  }

  function deliverLive(event: unknown) {
    for (const sub of [...subscribers]) {
      if (!sub.active) continue;
      if (sub.ready) sub.onItem(event);
      else sub.buffered.push(event);
    }
  }

  function flushReplay(sub: ChannelSubscriber, replay: unknown, subGen: number) {
    if (!sub.active || subGen !== generation) return;
    try {
      sub.onItem(replay);
      while (sub.active && subGen === generation && sub.buffered.length > 0) {
        const next = sub.buffered.shift()!;
        sub.onItem(next);
      }
    } finally {
      if (sub.active && subGen === generation) sub.ready = true;
    }
  }

  function startUpstream(gen: number) {
    connecting = true;
    void (async () => {
      let client: ObservationClientLike;
      try {
        client = await connect();
      } catch (error) {
        if (gen !== generation) return;
        teardown(gen, true, error);
        return;
      }
      if (gen !== generation || subscribers.size === 0) return;
      let handle: StreamHandleLike;
      try {
        handle = client.stream(tag, payload, (event) => {
          if (gen !== generation) return;
          tracker.apply(event);
          deliverLive(event);
        });
      } catch (error) {
        if (gen !== generation) return;
        teardown(gen, true, error);
        return;
      }
      if (gen !== generation || subscribers.size === 0) {
        try { handle.cancel(); } catch {}
        return;
      }
      connecting = false;
      upstream = handle;
      upstreamClient = client;
      handle.done.then(
        () => teardown(gen, false, undefined),
        (error) => teardown(gen, true, error),
      );
    })();
  }

  function subscribe(onItem: (item: any) => void): StreamHandleLike {
    const activeUpstream = connecting || upstream !== null;
    // A closing socket or an unknown event makes replay unreliable. Ask T3 for a fresh
    // stream for this reader and leave the existing readers on their original stream.
    const direct = (upstream !== null && !isClientOpen(upstreamClient))
      || (activeUpstream && tracker.hasSeenAuthoritative() && !tracker.canReplay());
    const replay = !direct && activeUpstream && tracker.canReplay();
    let isolated: StreamHandleLike | undefined;
    let resolveDone!: (value?: unknown) => void;
    let rejectDone!: (error: unknown) => void;
    const done = new Promise<unknown>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    done.catch(() => {});

    const sub: ChannelSubscriber = {
      active: true, ready: !replay, buffered: [], resolveDone, rejectDone,
      onItem(event) {
        if (!sub.active) return;
        try { onItem(event); } catch (error) { fail(error); }
      },
    };

    function cancel() {
      if (!sub.active) return;
      sub.active = false;
      sub.buffered.length = 0;
      resolveDone();
      if (direct) {
        directCancels.delete(cancel);
        try { isolated?.cancel(); } catch {}
      } else if (subscribers.delete(sub) && !subscribers.size) {
        teardown(generation, false, undefined);
      }
    }

    function fail(error: unknown) {
      // Only the failing consumer loses its subscription, even during a queued replay.
      rejectDone(error);
      cancel();
    }

    if (direct) {
      directCancels.add(cancel);
      void (async () => {
        const client = await connect();
        if (!sub.active) return;
        isolated = client.stream(tag, payload, sub.onItem);
        if (!sub.active) isolated.cancel();
        await isolated.done;
      })().then(cancel, fail);
    } else {
      subscribers.add(sub);
      if (!activeUpstream) {
        tracker.reset();
        startUpstream(++generation);
      } else if (replay) {
        const subGen = generation;
        const snapshot = tracker.buildReplay();
        queueMicrotask(() => flushReplay(sub, snapshot, subGen));
      }
    }
    return { done, cancel };
  }

  function isLiveFor(client: ObservationClientLike): boolean {
    return upstream !== null
      && upstreamClient === client
      && isClientOpen(client)
      && tracker.canReplay();
  }

  function close() {
    for (const cancel of directCancels) cancel();
    teardown(generation, false, undefined);
  }

  return { subscribe, isLiveFor, close };
}

/**
 * Multiplexes identical persistent local T3 subscriptions (`scheduledTasks.subscribe` and
 * `orchestration.subscribeShell({ omitIdleSubagents: true })`) across background observers
 * (push notifier and routine history).
 * - Preserves all known and unknown/newer T3 fields verbatim.
 * - Buffers live updates during late-joiner replay so the first live update is never dropped.
 * - Invalidates replayability if an unrecognized event kind arrives so obsolete snapshots are never replayed.
 * - Ref-counts subscribers and cancels upstream streams when the last subscriber leaves or on `close()`.
 */
export function createSharedT3Streams({
  connect,
}: {
  connect: () => Promise<ObservationClientLike>;
}) {
  // --- scheduledTasks.subscribe ({}) ---
  let latestTasksEvent: (Record<string, unknown> & { tasks: unknown[] }) | null = null;
  let tasksSeenAuthoritative = false;
  let tasksAuthoritative = false;

  const tasksChannel = createSharedChannel({
    connect,
    tag: "scheduledTasks.subscribe",
    payload: {},
    tracker: {
      reset() {
        latestTasksEvent = null;
        tasksSeenAuthoritative = false;
        tasksAuthoritative = false;
      },
      apply(event) {
        if (event && typeof event === "object" && Array.isArray((event as { tasks?: unknown }).tasks)) {
          latestTasksEvent = event as Record<string, unknown> & { tasks: unknown[] };
          tasksSeenAuthoritative = true;
          tasksAuthoritative = true;
        } else if (tasksSeenAuthoritative) {
          // Unknown non-snapshot task event after initial snapshot: avoid replaying stale tasks.
          tasksAuthoritative = false;
        }
      },
      canReplay: () => tasksAuthoritative && latestTasksEvent !== null,
      hasSeenAuthoritative: () => tasksSeenAuthoritative,
      buildReplay: () => ({ ...latestTasksEvent!, tasks: [...latestTasksEvent!.tasks] }),
    },
  });

  // --- orchestration.subscribeShell ({ omitIdleSubagents: true }) ---
  const shellThreads = new Map<string, Record<string, unknown> & { id: string }>();
  const shellProjects = new Map<string, Record<string, unknown> & { id: string }>();
  let shellHasProjects = false;
  let shellSnapshotExtra: Record<string, unknown> = {};
  let shellSeenAuthoritative = false;
  let shellAuthoritative = false;

  const shellChannel = createSharedChannel({
    connect,
    tag: "orchestration.subscribeShell",
    payload: { omitIdleSubagents: true },
    tracker: {
      reset() {
        shellThreads.clear();
        shellProjects.clear();
        shellHasProjects = false;
        shellSnapshotExtra = {};
        shellSeenAuthoritative = false;
        shellAuthoritative = false;
      },
      apply(event) {
        if (!event || typeof event !== "object") {
          if (shellSeenAuthoritative) shellAuthoritative = false;
          return;
        }
        const e = event as Record<string, unknown>;
        if (isProjectEnrichmentSnapshot(e)) {
          const snap = e.snapshot as { projects?: unknown } | undefined;
          if (Array.isArray(snap?.projects)) {
            shellHasProjects = true;
            for (const project of snap.projects) {
              if (project && typeof project === "object" && typeof (project as { id?: unknown }).id === "string") {
                shellProjects.set((project as { id: string }).id, project as Record<string, unknown> & { id: string });
              }
            }
          }
          return;
        }
        if (e.kind === "snapshot") {
          const snap = e.snapshot;
          if (snap && typeof snap === "object" && Array.isArray((snap as { threads?: unknown }).threads)) {
            const record = snap as Record<string, unknown> & { threads: unknown[]; projects?: unknown };
            shellThreads.clear();
            for (const thread of record.threads) {
              if (thread && typeof thread === "object" && typeof (thread as { id?: unknown }).id === "string") {
                shellThreads.set((thread as { id: string }).id, thread as Record<string, unknown> & { id: string });
              }
            }
            if (Array.isArray(record.projects)) {
              shellHasProjects = true;
              shellProjects.clear();
              for (const project of record.projects) {
                if (project && typeof project === "object" && typeof (project as { id?: unknown }).id === "string") {
                  shellProjects.set((project as { id: string }).id, project as Record<string, unknown> & { id: string });
                }
              }
            }
            const { threads: _t, projects: _p, ...extra } = record;
            shellSnapshotExtra = extra;
            shellSeenAuthoritative = true;
            shellAuthoritative = true;
          } else if (shellSeenAuthoritative) {
            shellAuthoritative = false;
          }
          return;
        }
        if (e.kind === "thread.updated") {
          const thread = e.thread;
          if (thread && typeof thread === "object" && typeof (thread as { id?: unknown }).id === "string") {
            const id = (thread as { id: string }).id;
            if (e.location === "archive") shellThreads.delete(id);
            else shellThreads.set(id, thread as Record<string, unknown> & { id: string });
          } else if (shellSeenAuthoritative) {
            shellAuthoritative = false;
          }
          return;
        }
        if (e.kind === "thread.removed") {
          if (typeof e.threadId === "string") shellThreads.delete(e.threadId);
          else if (shellSeenAuthoritative) shellAuthoritative = false;
          return;
        }
        if (e.kind === "project.updated") {
          const project = e.project;
          if (project && typeof project === "object" && typeof (project as { id?: unknown }).id === "string") {
            shellHasProjects = true;
            shellProjects.set((project as { id: string }).id, project as Record<string, unknown> & { id: string });
          }
          return;
        }
        if (e.kind === "project.removed") {
          if (typeof e.projectId === "string") shellProjects.delete(e.projectId);
          return;
        }
        // Unrecognized future shell event kind: forward verbatim to live subscribers, but do not
        // synthesize a snapshot from potentially stale folded state until the next authoritative snapshot.
        if (shellSeenAuthoritative) shellAuthoritative = false;
      },
      canReplay: () => shellAuthoritative,
      hasSeenAuthoritative: () => shellSeenAuthoritative,
      buildReplay: () => ({
        kind: "snapshot",
        snapshot: {
          ...shellSnapshotExtra,
          ...(shellHasProjects ? { projects: [...shellProjects.values()] } : {}),
          threads: [...shellThreads.values()],
        },
      }),
    },
  });

  return {
    subscribeTasks: tasksChannel.subscribe,
    subscribeShell: shellChannel.subscribe,
    /** Current live task snapshot if and only if the shared stream is open & authoritative on `client`. */
    currentTasks(client: ObservationClientLike): unknown[] | null {
      return tasksChannel.isLiveFor(client) && latestTasksEvent ? [...latestTasksEvent.tasks] : null;
    },
    /** Current live shell threads (`omitIdleSubagents: true`) if and only if open & authoritative on `client`. */
    currentShellThreads(client: ObservationClientLike): Record<string, unknown>[] | null {
      return shellChannel.isLiveFor(client) ? [...shellThreads.values()] : null;
    },
    close() {
      tasksChannel.close();
      shellChannel.close();
    },
  };
}

export type SharedT3Streams = ReturnType<typeof createSharedT3Streams>;
