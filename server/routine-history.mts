// T3 remains the scheduler. This stores observed dispatches and task-to-run
// references only; prompts, webhook tokens, bodies and errors are never stored.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ThreebotDb } from './db.mts';
import { isSilentRoutinePass } from '../shared/routine-pass.mts';
import { isProjectEnrichmentSnapshot, type SharedT3Streams } from './t3-observations.mts';
import { scheduledTaskIdFromMessageId } from './thread-meta.mts';

/** A scheduled task from T3's `scheduledTasks.subscribe`, as far as this file reads it. */
export type RoutineTask = { id: string; projectId?: string | null; threadId?: string | null; lastRunAt?: string | null; lastRunStatus?: string | null; runCount?: number };
/** A message of T3's thread projection; `scheduledTaskId` is absent on ordinary messages. */
type ProjectionMessage = { id: string; scheduledTaskId?: string | null };
type ProjectionRun = { id: string; threadId: string; userMessageId: string; requestedAt: string; startedAt?: string | null; status: unknown };
/** The parts of T3's `orchestration.getThreadProjection` result that point a run at a routine. */
export type RoutineProjection = { messages?: ProjectionMessage[] | null; runs?: ProjectionRun[] | null; turnItems?: ProjectionTurnItem[] | null };
/** The reply text is read to classify a run, never stored. */
type ProjectionTurnItem = { type?: string | null; runId?: string | null; text?: string | null };
/** One observed dispatch or execution. Only references, never content. */
export type RoutineHistoryRow = {
  id: string;
  taskId: string;
  at: string;
  status: string;
  trigger: 'webhook' | 'manual' | 'scheduled' | 'unknown';
  threadId: string | null;
  runId: string | null;
  source: 'dispatch' | 'execution';
};
type RoutineHistoryState = { version: 1; observingSince: string; rows: RoutineHistoryRow[] };
/** The most consecutive failures a row set can report; the web validator refuses more. */
const FAILURE_LIMIT = 200;
/** A thread from T3's shell subscription. */
type ShellThread = { id: string; projectId?: string | null; updatedAt?: string | null };
type TaskEvent = { tasks?: RoutineTask[] };
/** `thread` is set on `thread.updated`, `threadId` on `thread.removed`, `snapshot` on `snapshot`. */
type ShellEvent = {
  kind?: string;
  resolvedRepositoryIdentityRoots?: unknown;
  snapshot?: { threads?: ShellThread[] | null } | null;
  thread?: ShellThread;
  threadId?: string;
};
type RpcStream = { done: Promise<unknown>; cancel(): void };
/** The T3 RPC connection this needs (T3Client fits). Stream events are T3's JSON. */
export type RoutineRpcClient = {
  call(tag: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  stream(tag: string, payload: Record<string, unknown>, onItem: (event: any) => void): RpcStream;
};

const ID = /^[\w:%.-]{1,600}$/;
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'rolled_back']);
const stamp = (value: unknown): string | null => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const id = (value: unknown): string | null => typeof value === 'string' && ID.test(value) ? value : null;
const cancel = (stream: RpcStream | null | undefined) => { try { stream?.cancel(); } catch { /* A closed transport has already ended its reads. */ } };
const dispatchStatus = (value: string | null | undefined): string => ({ succeeded: 'dispatched', failed: 'dispatch_failed', running: 'dispatching' } as Partial<Record<string, string>>)[value as string] ?? 'unknown';
function triggerFromMessage(messageId: string | null | undefined, taskId: string): RoutineHistoryRow['trigger'] {
  const prefix = `scheduled-task-message:${taskId}:`;
  if (!messageId?.startsWith(prefix)) return 'unknown';
  const tail = messageId.slice(prefix.length);
  return tail.includes(':webhook:') || tail.startsWith('webhook:') ? 'webhook' : tail.endsWith(':manual') ? 'manual' : tail.endsWith(':scheduled') ? 'scheduled' : 'unknown';
}
/**
 * How many of the newest executions failed in a row, from the rows alone. A dispatch is a launch,
 * not an outcome, so it never adds to the streak; a dispatch that failed after the newest execution
 * means the last attempt never produced an observed run, so no streak is proven. Ties on `at` are
 * read as one instant: a group that is not unanimously `failed` stops the count before it.
 */
export function consecutiveObservedFailures(rows: readonly RoutineHistoryRow[]): number {
  const executions = rows.filter((row) => row.source === 'execution')
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at) || right.at.localeCompare(left.at) || right.id.localeCompare(left.id));
  const newest = executions[0];
  if (!newest) return 0;
  const newestAt = Date.parse(newest.at);
  if (rows.some((row) => row.source === 'dispatch' && row.status === 'dispatch_failed' && Number.isFinite(newestAt) && Date.parse(row.at) > newestAt + 5_000)) return 0;
  let count = 0;
  let index = 0;
  while (index < executions.length) {
    const at = executions[index].at;
    const instant = Date.parse(at);
    const group: RoutineHistoryRow[] = [];
    while (index < executions.length) {
      const next = executions[index];
      if (next.at !== at && Date.parse(next.at) !== instant) break;
      group.push(next); index++;
    }
    // Any other outcome, or a tie that mixes outcomes, ends the streak where it can no longer be proven.
    if (group.some((row) => row.status !== 'failed')) return Math.min(count, FAILURE_LIMIT);
    count += group.length;
  }
  return Math.min(count, FAILURE_LIMIT);
}

export function createRoutineHistory({ file, now = () => new Date().toISOString(), limit = 200, db }: { file: string; now?: () => string; limit?: number; db?: ThreebotDb }) {
  // Every reader goes through serial(), which loads it first.
  let state!: RoutineHistoryState; let queue: Promise<unknown> = Promise.resolve(); const previous = new Map<string, { lastRunAt: string | null; status: string | null | undefined; count: number | undefined }>();
  const load = async (): Promise<void> => {
    if (state) return;
    if (db) {
      const observingSince = db.getMeta('routine_history:observing_since') ?? now();
      if (!db.getMeta('routine_history:observing_since')) db.setMeta('routine_history:observing_since', observingSince);
      const rows = (db.raw.prepare('SELECT id, task_id, at, status, trigger_type, thread_id, run_id, source FROM routine_history ORDER BY at DESC').all() as Array<{
        id: string; task_id: string; at: string; status: string; trigger_type: RoutineHistoryRow['trigger'];
        thread_id: string | null; run_id: string | null; source: RoutineHistoryRow['source'];
      }>).map((row) => ({
        id: row.id, taskId: row.task_id, at: row.at, status: row.status, trigger: row.trigger_type,
        threadId: row.thread_id, runId: row.run_id, source: row.source,
      }));
      state = { version: 1, observingSince, rows };
      return;
    }
    try { state = JSON.parse(await fs.readFile(file, 'utf8')); if (state.version !== 1 || !Array.isArray(state.rows) || !stamp(state.observingSince)) throw new Error('Invalid routine history file'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; state = { version: 1, observingSince: now(), rows: [] }; }
  };
  const persist = async () => {
    if (db) {
      db.transaction(() => {
        db.setMeta('routine_history:observing_since', state.observingSince);
        db.raw.prepare('DELETE FROM routine_history').run();
        const insert = db.raw.prepare('INSERT INTO routine_history (id, task_id, at, status, trigger_type, thread_id, run_id, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        for (const row of state.rows) {
          insert.run(row.id, row.taskId, row.at, row.status, row.trigger, row.threadId, row.runId, row.source);
        }
      });
      return;
    }
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file + '.tmp', JSON.stringify(state) + '\n', { mode: 0o600 });
    await fs.rename(file + '.tmp', file);
  };
  const serial = <T,>(work: () => T | Promise<T>): Promise<T> => { const result = queue.catch(() => {}).then(async () => { await load(); return work(); }); queue = result; return result; };
  const merge = (rows: RoutineHistoryRow[]) => {
    const all = new Map(state.rows.map((row) => [row.id, row]));
    for (const row of rows) {
      const prior = all.get(row.id);
      // A later read without the reply must not erase a pass already observed for the same run.
      all.set(row.id, prior?.status === 'passed' && row.status === 'completed' ? prior : row);
    }
    const counts = new Map<string, number>();
    state.rows = [...all.values()].sort((a,b) => b.at.localeCompare(a.at)).filter((row) => { const n = (counts.get(row.taskId) ?? 0) + 1; counts.set(row.taskId, n); return n <= limit; });
  };
  return {
    consumeTasks(tasks: RoutineTask[]) { return serial(async () => {
      const rows: RoutineHistoryRow[] = [];
      for (const task of tasks) {
        const taskId = id(task.id); if (!taskId) continue;
        const current = { lastRunAt: stamp(task.lastRunAt), status: task.lastRunStatus, count: task.runCount };
        const old = previous.get(taskId);
        // A reconnect's initial summary is not an observed run. Leave it in
        // the task summary, and recover actual executions from projections.
        if (old && current.lastRunAt && (old.lastRunAt !== current.lastRunAt || old.status !== current.status)) rows.push({ id: `dispatch:${taskId}:${current.lastRunAt}`, taskId, at: current.lastRunAt, status: dispatchStatus(current.status), trigger: 'unknown', threadId: id(task.threadId), runId: null, source: 'dispatch' });
        previous.set(taskId, current);
      }
      merge(rows); await persist();
    }); },
    consumeProjection(projection: RoutineProjection, taskIds: ReadonlySet<string>) { return serial(async () => {
      const allMessages = new Map((projection.messages ?? []).filter((m) => id(m.id)).map((m) => [m.id, m]));
      // The last assistant reply of each run, only to classify a quiet pass. Nothing is stored from it.
      const replies = new Map<string, string>();
      for (const item of projection.turnItems ?? []) {
        if (item.type === 'assistant_message' && typeof item.runId === 'string' && typeof item.text === 'string') replies.set(item.runId, item.text);
      }
      const rows: RoutineHistoryRow[] = [];
      for (const run of projection.runs ?? []) {
        if (!id(run.id) || !id(run.threadId) || !stamp(run.requestedAt) || typeof run.status !== 'string') continue;
        const message = allMessages.get(run.userMessageId);
        // Trust `scheduledTaskId` when the triggering message is in the projection; fall back to
        // `run.userMessageId` only when T3 trimmed the triggering message out of a long run.
        const rawTaskId = message ? message.scheduledTaskId : scheduledTaskIdFromMessageId(run.userMessageId);
        if (typeof rawTaskId !== 'string' || !taskIds.has(rawTaskId)) continue;
        const taskId = rawTaskId;
        // No assistant text, title, errors or user-supplied data goes in this file. A reply is read
        // only to tell a quiet (pass) apart; the row keeps the classification, not the words.
        const observed = TERMINAL.has(run.status) || ['queued','preparing','starting','running','waiting'].includes(run.status) ? run.status : 'unknown';
        const status = run.status === 'completed' && isSilentRoutinePass(replies.get(run.id) ?? '') ? 'passed' : observed;
        rows.push({ id: `execution:${run.threadId}:${run.id}`, taskId, at: stamp(run.startedAt) ?? run.requestedAt, status, trigger: triggerFromMessage(message?.id ?? run.userMessageId, taskId), threadId: run.threadId, runId: run.id, source: 'execution' });
      }
      merge(rows); if (rows.length) await persist();
    }); },
    get(taskId: string) { return serial(() => {
      const rows = state.rows.filter((row) => row.taskId === taskId);
      // The same count the list uses, so the history card and the row never disagree.
      return { observingSince: state.observingSince, incomplete: true, rows, consecutiveFailures: consecutiveObservedFailures(rows) };
    }); },
    /** The newest observed execution per task, from the persisted refs only: no T3 read. */
    latest(taskIds: string[]) { return serial(() => {
      const tasks: Record<string, { threadId: string; runId: string; at: string; status: string; consecutiveFailures: number }> = {};
      for (const taskId of taskIds) {
        const taskRows = state.rows.filter((entry) => entry.taskId === taskId);
        const row = taskRows.filter((entry) => entry.source === 'execution' && entry.threadId)
          .sort((left, right) => Date.parse(right.at) - Date.parse(left.at) || right.at.localeCompare(left.at) || right.id.localeCompare(left.id))[0];
        if (row?.threadId) tasks[taskId] = { threadId: row.threadId, runId: row.runId ?? '', at: row.at, status: row.status, consecutiveFailures: consecutiveObservedFailures(taskRows) };
      }
      return tasks;
    }); },
    remove(taskId: string) { return serial(async () => { state.rows = state.rows.filter((r) => r.taskId !== taskId); previous.delete(taskId); await persist(); }); },
  };
}

/** Register behind the gateway's existing authentication boundary. One handler
 * owns both read subscriptions (or joins shared local streams); close() is available to tests/shutdown owners. */
export function createRoutineHistoryRoutes({
  rpc,
  streams,
  readProjection,
  file,
  timeoutMs = 15000,
  db,
  maskObject,
}: {
  rpc: () => Promise<RoutineRpcClient>;
  /** Optional shared persistent local T3 streams (shared with push notifier). */
  streams?: Pick<SharedT3Streams, 'subscribeShell' | 'subscribeTasks'>;
  /** Optional client-scoped projection coalescer for background observer reads. */
  readProjection?: (client: RoutineRpcClient, threadId: string, timeoutMs: number) => Promise<unknown>;
  file: string;
  timeoutMs?: number;
  db?: ThreebotDb;
  maskObject?: <T>(value: T) => T;
}) {
  const safeJson = <T,>(value: T) => JSON.stringify(maskObject ? maskObject(value) : value);
  const bounded = <T,>(promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Routine read timed out')), timeoutMs); })]).finally(() => clearTimeout(timer));
  };
  const fetchProjection = (active: RoutineRpcClient, threadId: string) =>
    readProjection ? readProjection(active, threadId, timeoutMs) : active.call('orchestration.getThreadProjection', { threadId }, timeoutMs);
  const history = createRoutineHistory({ file, db });
  let connection: RoutineRpcClient | null | undefined; let starting: Promise<void> | null | undefined; let taskStream: RpcStream | null | undefined; let shellStream: RpcStream | null | undefined; let tasks: RoutineTask[] = [];
  let healthy = false; let pending: Promise<unknown> = Promise.resolve(); const stamps = new Map<string, string | null | undefined>(); const threads = new Map<string, ShellThread>();
  const work = new Map<string, ShellThread>(); let workers = 0;
  let session = 0;
  let closeCount = 0;
  const enqueue = (thread: ShellThread) => {
    if (!tasks.some((task) => task.projectId === thread.projectId) || stamps.get(thread.id) === thread.updatedAt) return;
    work.set(thread.id, thread);
    pump();
  };
  const pump = () => {
    while (connection && workers < 2 && work.size) { // Reads wait for the next connection, which re-queues every thread.
      const active = connection;
      const [key, thread] = work.entries().next().value!; work.delete(key); workers++;
      void bounded(fetchProjection(active, key)).then(async (projection) => {
        await history.consumeProjection(projection as RoutineProjection, new Set(tasks.map((task) => task.id)));
        if (connection === active && threads.get(key) === thread) stamps.set(key, thread.updatedAt);
      }).catch(() => { healthy = false; }).finally(() => { workers--; pump(); });
    }
  };
  // A new-thread routine has no stored thread id. When its page is opened, read only the handful of
  // threads that changed around its last dispatch, newest first, and stop at the first execution it
  // finds. This is a bounded backfill, not a watcher: the streams above record later runs.
  const scanning = new Set<string>();
  const findRunThread = async (task: RoutineTask): Promise<void> => {
    if (!connection || task.threadId || !task.projectId || scanning.has(task.id)) return;
    scanning.add(task.id);
    try {
      const since = task.lastRunAt ? Date.parse(task.lastRunAt) - 5 * 60_000 : 0;
      const candidates = [...threads.values()]
        .filter((thread) => thread.projectId === task.projectId && (!since || (Date.parse(thread.updatedAt ?? "") || 0) >= since))
        .sort((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""))
        .slice(0, 8);
      for (const thread of candidates) {
        if (!connection || stamps.get(thread.id) === thread.updatedAt) continue;
        const active = connection;
        await bounded(fetchProjection(active, thread.id)).then(async (projection) => {
          await history.consumeProjection(projection as RoutineProjection, new Set(tasks.map((entry) => entry.id)));
          if (connection === active && threads.get(thread.id) === thread) stamps.set(thread.id, thread.updatedAt);
        }).catch(() => { healthy = false; });
        if ((await history.get(task.id)).rows.some((row) => row.source === 'execution')) break;
      }
    } finally {
      scanning.delete(task.id);
    }
  };
  const ready = async (): Promise<void> => {
    const closeToken = closeCount;
    const client = await bounded(rpc());
    if (closeToken !== closeCount) throw new Error('Routine history closed');
    if (client === connection && taskStream && shellStream) return;
    if (starting) return starting;
    connection = client;
    const startSession = ++session;
    starting = (async () => {
      cancel(taskStream); cancel(shellStream); taskStream = null; shellStream = null;
      stamps.clear(); threads.clear(); work.clear();
      let resolveTasks!: () => void; const first = new Promise<void>((resolve) => { resolveTasks = resolve; });
      const onTaskEvent = (event: TaskEvent) => {
        if (session !== startSession || !Array.isArray(event?.tasks)) return;
        const snapshot = event.tasks;
        tasks = snapshot;
        pending = pending.catch(() => {}).then(() => history.consumeTasks(snapshot));
        pending.then(() => { if (session === startSession) healthy = true; resolveTasks(); }, () => { if (session === startSession) healthy = false; resolveTasks(); });
        for (const thread of threads.values()) enqueue(thread);
      };
      const openedTasks = streams
        ? streams.subscribeTasks(onTaskEvent)
        : client.stream('scheduledTasks.subscribe', {}, onTaskEvent);
      taskStream = openedTasks;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          first,
          openedTasks.done.then(
            () => { throw new Error('Routine task stream ended'); },
            (error) => { throw error; },
          ),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Routine subscription timed out')), timeoutMs); }),
        ]);
      } catch (error) {
        cancel(openedTasks);
        if (taskStream === openedTasks) taskStream = null;
        if (connection === client) connection = null;
        healthy = false;
        throw error;
      } finally { clearTimeout(timer); }
      if (closeToken !== closeCount || session !== startSession || connection !== client) {
        cancel(openedTasks);
        if (taskStream === openedTasks) taskStream = null;
        throw new Error('Routine history closed');
      }
      const onShellEvent = (event: ShellEvent) => {
        if (session !== startSession) return;
        // A project-only enrichment snapshot (no threads) is not the roster: it must not reset it.
        if (isProjectEnrichmentSnapshot(event)) return;
        if (event.kind === 'thread.removed' && typeof event.threadId === 'string') {
          threads.delete(event.threadId);
          stamps.delete(event.threadId);
          work.delete(event.threadId);
          return;
        }
        if (event.kind === 'snapshot') {
          if (!Array.isArray(event.snapshot?.threads)) return;
          const list = event.snapshot.threads.filter((thread): thread is ShellThread => Boolean(thread && typeof thread.id === 'string'));
          const nextIds = new Set(list.map((thread) => thread.id));
          for (const key of threads.keys()) if (!nextIds.has(key)) threads.delete(key);
          for (const key of stamps.keys()) if (!nextIds.has(key)) stamps.delete(key);
          for (const key of work.keys()) if (!nextIds.has(key)) work.delete(key);
          for (const thread of list) { threads.set(thread.id, thread); enqueue(thread); }
          return;
        }
        if (event.kind === 'thread.updated' && event.thread && typeof event.thread.id === 'string') {
          threads.set(event.thread.id, event.thread);
          enqueue(event.thread);
        }
      };
      const openedShell = streams
        ? streams.subscribeShell(onShellEvent)
        : client.stream('orchestration.subscribeShell', { omitIdleSubagents: true }, onShellEvent);
      shellStream = openedShell;
      const stopped = () => {
        if (session !== startSession || connection !== client) return;
        connection = null; healthy = false;
        const oldTasks = taskStream; const oldShell = shellStream;
        taskStream = null; shellStream = null;
        cancel(oldTasks); cancel(oldShell);
      };
      openedTasks.done.then(stopped, stopped);
      openedShell.done.then(stopped, stopped);
    })().finally(() => { starting = null; });
    return starting;
  };
  return {
    history,
    async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
      if (url.pathname !== '/api/routine-history' && url.pathname !== '/api/routine-history/latest') return false;
      res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store');
      if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(JSON.stringify({ error: 'Use GET' })); return true; }
      if (url.pathname === '/api/routine-history/latest') {
        const ids = (url.searchParams.get('tasks') ?? '').split(',').map((value) => value.trim()).filter(Boolean);
        if (!ids.length || ids.length > 50 || ids.some((taskId) => !ID.test(taskId))) {
          res.writeHead(400); res.end(JSON.stringify({ error: 'Invalid routine IDs' })); return true;
        }
        try { const tasks = await history.latest(ids); res.writeHead(200); res.end(safeJson({ tasks })); }
        catch { res.writeHead(503); res.end(JSON.stringify({ error: 'Routine history is temporarily unavailable' })); }
        return true;
      }
      const taskId = id(url.searchParams.get('task'));
      if (!taskId) { res.writeHead(400); res.end(JSON.stringify({ error: 'Invalid routine ID' })); return true; }
      try {
        await ready(); await pending;
        const target = tasks.find((task) => task.id === taskId);
        if (!target) { res.writeHead(404); res.end(JSON.stringify({ error: 'Routine not found' })); return true; }
        // New-thread runs: find the conversation from this task's last dispatch, once per open.
        await findRunThread(target);
        const result = await history.get(taskId);
        res.writeHead(200); res.end(safeJson({ ...result, observing: healthy }));
      } catch { res.writeHead(503); res.end(JSON.stringify({ error: 'Routine history is temporarily unavailable' })); }
      return true;
    },
    close() {
      closeCount += 1;
      session += 1;
      connection = null;
      healthy = false;
      const oldTasks = taskStream;
      const oldShell = shellStream;
      taskStream = null;
      shellStream = null;
      work.clear();
      cancel(oldTasks);
      cancel(oldShell);
    },
  };
}
