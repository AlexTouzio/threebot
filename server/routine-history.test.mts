import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { consecutiveObservedFailures, createRoutineHistory, createRoutineHistoryRoutes, type RoutineHistoryRow } from './routine-history.mts';
import { createDatabase } from './db.mts';
const task = { id: 'task-1', projectId: 'project', threadId: 'thread', lastRunAt: '2026-10-31T12:00:00Z', lastRunStatus: 'succeeded', runCount: 12 };
const projection = (status = 'completed') => ({ messages: [{ id: 'scheduled-task-message:task-1:123:manual', scheduledTaskId: 'task-1', text: 'PRIVATE PROMPT AND TOKEN' }], runs: [{ id: 'run-1', threadId: 'thread', userMessageId: 'scheduled-task-message:task-1:123:manual', requestedAt: '2026-10-31T12:00:00Z', startedAt: '2026-10-31T12:00:01Z', status }] });
async function fixture(t: TestContext, options: { now?: () => string; limit?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'routine-history-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const file = join(root, 'history.json');
  return { file, history: createRoutineHistory({ file, ...options }) };
}
test('initial summary is not fabricated history; subsequent dispatch differs from execution', async (t) => {
  const { history, file } = await fixture(t);
  await history.consumeTasks([task]); assert.deepEqual((await history.get(task.id)).rows, []);
  await history.consumeTasks([{ ...task, lastRunAt: '2026-10-31T13:00:00Z', runCount: 13 }]);
  let rows = (await history.get(task.id)).rows; assert.equal(rows[0].status, 'dispatched'); assert.equal(rows[0].source, 'dispatch'); assert.equal(rows[0].runId, null);
  await history.consumeProjection(projection('running'), new Set([task.id]));
  await history.consumeProjection(projection(), new Set([task.id]));
  rows = (await history.get(task.id)).rows; assert.equal(rows.length, 2); assert.equal(rows[1].status, 'completed'); assert.equal(rows[1].trigger, 'manual'); assert.equal(rows[1].runId, 'run-1');
  assert.ok(!(await readFile(file, 'utf8')).includes('PRIVATE'));
  assert.deepEqual(await createRoutineHistory({ file }).get(task.id), await history.get(task.id));
});
test('a completed run whose reply ends in (pass) is recorded as passed, with no reply text kept', async (t) => {
  const { history, file } = await fixture(t);
  const pass = { ...projection('completed'), turnItems: [{ type: 'assistant_message', runId: 'run-1', text: 'Nothing new. (pass)' }] };
  await history.consumeProjection(pass, new Set([task.id]));
  let rows = (await history.get(task.id)).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'passed'); assert.equal(rows[0].source, 'execution');
  assert.ok(!(await readFile(file, 'utf8')).includes('Nothing new'), 'the reply itself is never stored');
  // A later read of the same run without its reply keeps the pass it already observed.
  await history.consumeProjection(projection('completed'), new Set([task.id]));
  rows = (await history.get(task.id)).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'passed');
  // A status line ending in the word is still a report and stays completed.
  await history.consumeProjection({ ...projection('completed'), runs: [{ ...projection().runs[0], id: 'run-2' }], turnItems: [{ type: 'assistant_message', runId: 'run-2', text: '- lint (pass)' }] }, new Set([task.id]));
  rows = (await history.get(task.id)).rows;
  assert.ok(rows.some((row) => row.runId === 'run-2' && row.status === 'completed'));
});
test('run references require explicit scheduledTaskId and matching userMessageId', async (t) => {
  const { history } = await fixture(t);
  const p = projection(); p.messages[0].scheduledTaskId = 'other-task';
  await history.consumeProjection(p, new Set([task.id])); assert.equal((await history.get(task.id)).rows.length, 0);
  p.messages[0].scheduledTaskId = task.id; p.runs[0].userMessageId = 'unrelated';
  await history.consumeProjection(p, new Set([task.id])); assert.equal((await history.get(task.id)).rows.length, 0);
});
test('concurrent writes merge, bound retention per task and keep skipped/failed/cancelled distinct', async (t) => {
  const { history } = await fixture(t, { limit: 2 });
  await Promise.all(['completed','failed','cancelled'].map((status, n) => { const p = projection(status); p.runs[0].id += n; p.runs[0].startedAt = `2026-10-31T12:0${n}:01Z`; return history.consumeProjection(p, new Set([task.id])); }));
  const result = await history.get(task.id); assert.equal(result.incomplete, true); assert.deepEqual(result.rows.map(r=>r.status), ['cancelled','failed']);
  // Never infer a skipped timer or agent completion from a counter alone.
  await history.consumeTasks([task]); await history.consumeTasks([{...task, runCount: 99}]); assert.equal((await history.get(task.id)).rows.length, 2);
  await history.remove(task.id); assert.equal((await history.get(task.id)).rows.length, 0);
});
test('gateway handler subscribes read-only, records linked executions and rejects invalid requests', async (t) => {
  const { file } = await fixture(t); const calls: string[] = []; const listeners = new Map<string, (event: unknown) => void>();
  const client = {
    stream(tag: string, payload: unknown, onItem: (event: unknown) => void) { calls.push(tag); listeners.set(tag, onItem); queueMicrotask(() => onItem(tag === 'scheduledTasks.subscribe' ? { tasks: [task] } : { kind: 'snapshot', snapshot: { threads: [{ id: 'thread', projectId: 'project', updatedAt: 'now' }] } })); return { cancel() {}, done: new Promise(() => {}) }; },
    async call(tag: string) { calls.push(tag); assert.equal(tag, 'orchestration.getThreadProjection'); return projection(); },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req,res) => { if (!(await routes.handle(req,res,new URL(req.url!,'http://localhost')))) { res.writeHead(404); res.end(); } }); server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/routine-history`;
  assert.equal((await fetch(url)).status, 400); assert.equal((await fetch(url+'?task=task-1',{method:'POST'})).status, 405);
  let response = await fetch(url+'?task=task-1'); assert.equal(response.status, 200);
  response = await fetch(url+'?task=task-1'); const result = await response.json(); assert.equal(result.rows[0].status,'completed');
  assert.equal((await fetch(url+'?task=missing')).status,404);
  assert.deepEqual([...new Set(calls)].sort(), ['orchestration.getThreadProjection','orchestration.subscribeShell','scheduledTasks.subscribe']);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});
test('a T3 disconnect with projection reads still queued does not throw from the read queue', async (t) => {
  const { file } = await fixture(t);
  const unhandled: unknown[] = []; const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled); t.after(() => { process.off('unhandledRejection', onUnhandled); });
  const reads: (() => void)[] = []; let dropShell!: () => void;
  const threads = ['a', 'b', 'c'].map((id) => ({ id, projectId: 'project', updatedAt: 'now' }));
  const client = {
    stream(tag: string, payload: unknown, onItem: (event: unknown) => void) {
      queueMicrotask(() => onItem(tag === 'scheduledTasks.subscribe' ? { tasks: [task] } : { kind: 'snapshot', snapshot: { threads } }));
      const done = tag === 'orchestration.subscribeShell' ? new Promise<void>((resolve) => { dropShell = resolve; }) : new Promise<void>(() => {});
      return { cancel() {}, done };
    },
    // Two reads run at once; the third waits in the queue.
    call() { return new Promise((resolve) => { reads.push(() => resolve(projection())); }); },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  t.after(() => routes.close());
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  assert.equal((await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/routine-history?task=task-1`)).status, 200);
  await t.waitFor(() => assert.equal(reads.length, 2));
  dropShell(); await new Promise((resolve) => setTimeout(resolve, 10)); // T3 goes away
  reads.shift()!(); await new Promise((resolve) => setTimeout(resolve, 50)); // a read finishes after that
  assert.deepEqual(unhandled, []);
});

test('a new-thread routine finds its conversation from the last dispatch, newest threads first', async (t) => {
  const { file } = await fixture(t);
  const newThreadTask = { id: 'task-new', projectId: 'project', threadId: null, lastRunAt: '2026-10-31T12:00:00Z', lastRunStatus: 'succeeded', runCount: 3 };
  const calls: string[] = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const client = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      calls.push(tag); listeners.set(tag, onItem);
      queueMicrotask(() => onItem(tag === 'scheduledTasks.subscribe' ? { tasks: [newThreadTask] } : {
        kind: 'snapshot',
        snapshot: { threads: [
          { id: 'later-user-thread', projectId: 'project', updatedAt: '2026-10-31T12:02:00Z' },
          { id: 'routine-thread', projectId: 'project', updatedAt: '2026-10-31T12:00:05Z' },
          { id: 'old-thread', projectId: 'project', updatedAt: '2026-09-01T00:00:00Z' },
          { id: 'other-project', projectId: 'elsewhere', updatedAt: '2026-10-31T12:00:05Z' },
        ] },
      }));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    async call(tag: string, payload: { threadId: string }) {
      calls.push(`${tag}:${payload.threadId}`);
      // The routine's message and run live in routine-thread; the other recent thread is a manual one.
      if (payload.threadId === 'routine-thread') return {
        messages: [{ id: 'scheduled-task-message:task-new:123:manual', scheduledTaskId: 'task-new', text: 'PRIVATE PROMPT AND TOKEN' }],
        runs: [{ id: 'run-1', threadId: 'routine-thread', userMessageId: 'scheduled-task-message:task-new:123:manual', requestedAt: '2026-10-31T12:00:00Z', startedAt: '2026-10-31T12:00:01Z', status: 'completed' }],
      };
      return { messages: [{ id: 'manual', runId: 'manual-run', text: 'hello' }], runs: [{ id: 'manual-run', threadId: payload.threadId, userMessageId: 'manual', requestedAt: '2026-10-31T12:02:00Z', startedAt: '2026-10-31T12:02:01Z', status: 'completed' }] };
    },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/routine-history?task=task-new`);
  assert.equal(response.status, 200);
  const result = await response.json();
  const execution = result.rows.find((row: { source: string }) => row.source === 'execution');
  assert.equal(execution.threadId, 'routine-thread');
  assert.equal(execution.runId, 'run-1');
  assert.ok(!calls.includes('orchestration.getThreadProjection:other-project'), 'a thread in another project is never read');
  assert.ok(calls.filter((call) => call.startsWith('orchestration.getThreadProjection:')).length <= 8, 'the backfill is bounded');
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});


test('persisted executions answer the latest thread per task without starting T3 streams', async (t) => {
  const { file, history } = await fixture(t);
  await history.consumeProjection(projection('completed'), new Set([task.id]));
  const calls: string[] = [];
  const client = { stream(tag: string) { calls.push(tag); return { cancel() {}, done: new Promise(() => {}) }; }, async call() { calls.push('call'); return {}; } };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/routine-history/latest?tasks=${encodeURIComponent(task.id)},missing`);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.tasks[task.id], { threadId: 'thread', runId: 'run-1', at: '2026-10-31T12:00:01Z', status: 'completed', consecutiveFailures: 0 });
  assert.equal(result.tasks.missing, undefined);
  assert.deepEqual(calls, [], 'a persisted lookup must not open T3 streams');
  assert.equal((await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/routine-history/latest?tasks=`)).status, 400);
});

test('removed threads and authoritative snapshots evict stale thread caches, queued work, and in-flight stamps', async (t) => {
  const { file } = await fixture(t);
  const listeners = new Map<string, (event: unknown) => void>();
  const reads: string[] = [];
  const pendingReads = new Map<string, () => void>();
  const client = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      listeners.set(tag, onItem);
      queueMicrotask(() => onItem(
        tag === 'scheduledTasks.subscribe'
          ? { tasks: [task] }
          : { kind: 'snapshot', snapshot: { threads: [] } },
      ));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    call(_tag: string, payload: Record<string, unknown>) {
      const threadId = String(payload.threadId);
      reads.push(threadId);
      if (threadId === 'inflight' || threadId === 'blocker') {
        return new Promise((resolve) => { pendingReads.set(threadId, () => resolve(projection())); });
      }
      return Promise.resolve(projection());
    },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });

  assert.equal((await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/routine-history?task=task-1`)).status, 200);
  const emitShell = listeners.get('orchestration.subscribeShell')!;
  const emitTasks = listeners.get('scheduledTasks.subscribe')!;

  // Threads in another project sit in `threads` until a task matches their project.
  emitShell({ kind: 'thread.updated', thread: { id: 'removed-event', projectId: 'project-b', updatedAt: 'u1' } });
  emitShell({ kind: 'thread.updated', thread: { id: 'removed-snapshot', projectId: 'project-b', updatedAt: 'u1' } });
  emitShell({ kind: 'thread.removed', threadId: 'removed-event' });
  // Authoritative snapshot replaces the roster, evicting removed-snapshot while keeping surviving.
  emitShell({ kind: 'snapshot', snapshot: { threads: [{ id: 'surviving', projectId: 'project-b', updatedAt: 'u1' }] } });
  // A project-only enrichment snapshot (empty threads + resolvedRepositoryIdentityRoots) must not wipe surviving.
  emitShell({ kind: 'snapshot', resolvedRepositoryIdentityRoots: {}, snapshot: { threads: [] } });

  // Fill both worker slots (inflight, blocker) and queue a third thread (queued), then remove queued and inflight.
  emitShell({ kind: 'thread.updated', thread: { id: 'inflight', projectId: 'project', updatedAt: 'u1' } });
  emitShell({ kind: 'thread.updated', thread: { id: 'blocker', projectId: 'project', updatedAt: 'u1' } });
  emitShell({ kind: 'thread.updated', thread: { id: 'queued', projectId: 'project', updatedAt: 'u1' } });
  emitShell({ kind: 'thread.removed', threadId: 'queued' });
  emitShell({ kind: 'thread.removed', threadId: 'inflight' });

  pendingReads.get('inflight')!();
  pendingReads.get('blocker')!();
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.ok(!reads.includes('queued'), 'removing a queued thread must cancel its pending projection read');

  // Re-adding `inflight` with the same updatedAt must trigger a read (proving the completed in-flight read did not restore a stale stamp).
  const beforeReadd = reads.filter((id) => id === 'inflight').length;
  emitShell({ kind: 'thread.updated', thread: { id: 'inflight', projectId: 'project', updatedAt: 'u1' } });
  await new Promise((resolve) => setTimeout(resolve, 25));
  pendingReads.get('inflight')?.();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(reads.filter((id) => id === 'inflight').length, beforeReadd + 1, 'in-flight read after removal must not restore stamp');

  // Adding a task for project-b enqueues every retained thread in project-b.
  emitTasks({ tasks: [task, { ...task, id: 'task-b', projectId: 'project-b' }] });
  await t.waitFor(() => assert.ok(reads.includes('surviving'), 'enrichment snapshot must preserve surviving thread'));
  // Yield to the mock projection, then wait behind its serialized file write
  // before the fixture attempts to remove the directory.
  await new Promise<void>(resolve => setImmediate(resolve));
  await routes.history.get(task.id);

  assert.ok(!reads.includes('removed-event'), 'thread.removed must evict thread from cache');
  assert.ok(!reads.includes('removed-snapshot'), 'authoritative snapshot must evict absent threads');
});

// ---- consecutive observed failures -------------------------------------------------------------
let rowSeq = 0;
const execution = (at: string, status: string, extra: Partial<RoutineHistoryRow> = {}): RoutineHistoryRow => ({
  id: `execution:t:${++rowSeq}`, taskId: 'task-fail', at, status, trigger: 'scheduled', threadId: 'thread', runId: `run-${rowSeq}`, source: 'execution', ...extra,
});
const dispatch = (at: string, status: string, extra: Partial<RoutineHistoryRow> = {}): RoutineHistoryRow => ({
  id: `dispatch:t:${at}`, taskId: 'task-fail', at, status, trigger: 'scheduled', threadId: null, runId: null, source: 'dispatch', ...extra,
});

test('a streak counts consecutive failed executions and stops at any other outcome', () => {
  assert.equal(consecutiveObservedFailures([]), 0, 'no rows is no streak');
  assert.equal(consecutiveObservedFailures([dispatch('2026-11-01T10:00:00Z', 'dispatched')]), 0, 'a dispatch is not an outcome');
  assert.equal(consecutiveObservedFailures([execution('2026-11-01T10:00:00Z', 'failed')]), 1);
  const three = [execution('2026-11-01T10:00:00Z', 'failed'), execution('2026-11-01T10:01:00Z', 'failed'), execution('2026-11-01T10:02:00Z', 'failed')];
  assert.equal(consecutiveObservedFailures(three), 3);
  assert.equal(consecutiveObservedFailures([...three, dispatch('2026-11-01T10:02:30Z', 'dispatched')]), 3, 'a dispatch between runs adds nothing and hides nothing');
  for (const status of ['completed', 'passed', 'cancelled', 'interrupted', 'rolled_back', 'queued', 'preparing', 'starting', 'running', 'waiting', 'unknown']) {
    assert.equal(consecutiveObservedFailures([execution('2026-11-01T10:03:00Z', status), ...three]), 0, `${status} ends a streak`);
    assert.equal(consecutiveObservedFailures([execution('2026-11-01T10:03:00Z', 'failed'), execution('2026-11-01T10:02:00Z', 'failed'), execution('2026-11-01T10:01:00Z', status), execution('2026-11-01T10:00:00Z', 'failed')]), 2, `${status} stops the count where it was`);
  }
});

test('a tie on the same instant is one observation, and a mixed tie stops before it', () => {
  const tied = [execution('2026-11-01T10:00:00Z', 'failed', { id: 'execution:t:a' }), execution('2026-11-01T10:00:00Z', 'failed', { id: 'execution:t:b' })];
  assert.equal(consecutiveObservedFailures(tied), 2, 'two runs that started at one instant are two failures');
  const mixed = [execution('2026-11-01T10:00:00Z', 'failed', { id: 'execution:t:a' }), execution('2026-11-01T10:00:00Z', 'completed', { id: 'execution:t:b' }), execution('2026-11-01T09:00:00Z', 'failed', { id: 'execution:t:c' })];
  assert.equal(consecutiveObservedFailures(mixed), 0, 'the tie is not read as one outcome or the other');
  assert.equal(consecutiveObservedFailures([...mixed.map((row) => ({ ...row, taskId: 'task-tie' })), execution('2026-11-01T11:00:00Z', 'failed', { id: 'execution:t:new' })]), 1, 'a proven failure after the tie still counts');
  assert.equal(consecutiveObservedFailures([execution('2026-11-01T10:00:00Z', 'failed'), execution('2026-11-01T10:00:00.000Z', 'failed'), execution('2026-11-01T09:00:00Z', 'failed')]), 3, 'the same instant written two ways is still one instant, and both runs count');
});

test('a dispatch that failed after the newest execution invalidates the streak it cannot prove', () => {
  const failed = execution('2026-11-01T10:00:00Z', 'failed');
  assert.equal(consecutiveObservedFailures([failed, dispatch('2026-11-01T10:00:10Z', 'dispatch_failed')]), 0, 'the last attempt never ran, so no streak is proven');
  assert.equal(consecutiveObservedFailures([failed, dispatch('2026-11-01T10:00:05Z', 'dispatch_failed')]), 1, 'within the same five seconds it is still the same attempt');
  assert.equal(consecutiveObservedFailures([failed, dispatch('2026-11-01T09:59:00Z', 'dispatch_failed')]), 1, 'an older failed dispatch says nothing about the newer run');
});

test('the count is bounded at the retention limit', () => {
  const many = Array.from({ length: 260 }, (_, index) => execution(new Date(Date.UTC(2026, 10, 1, 0, 0, index)).toISOString(), 'failed'));
  assert.equal(consecutiveObservedFailures(many), 200);
});

test('the gateway reports the same streak in the history and in the latest run, across a SQLite reread', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'routine-history-failures-'));
  const file = join(root, 'history.json');
  const db = createDatabase(join(root, 'threebot.db'));
  // The database is closed before the folder goes: Windows cannot remove an open file, and t.after runs in order.
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const saved = createRoutineHistory({ file, db });
  for (const [index, status] of ['failed', 'failed', 'failed', 'completed'].entries()) {
    const p = projection(status);
    p.runs[0].id = `run-${index}`;
    p.runs[0].startedAt = `2026-10-31T12:0${index}:01Z`;
    await saved.consumeProjection(p, new Set([task.id]));
  }
  const expected = { threadId: 'thread', runId: 'run-3', at: '2026-10-31T12:03:01Z', status: 'completed', consecutiveFailures: 0 };
  const inMemory = await saved.latest([task.id]);
  assert.deepEqual(inMemory[task.id], expected);
  assert.equal((await saved.get(task.id)).consecutiveFailures, 0, 'a completed run ends the streak in the same answer');
  // The count is computed from what was persisted, not from this process's memory.
  const reread = createRoutineHistory({ file, db });
  assert.deepEqual(await reread.latest([task.id]), inMemory);
  const history = (await reread.get(task.id)).consecutiveFailures;
  assert.equal(history, 0);
  // Two failed runs after the completed one are a proven streak of two, on top of the one it ended.
  for (const index of [4, 5]) {
    const p = projection('failed');
    p.runs[0].id = `run-${index}`;
    p.runs[0].startedAt = `2026-10-31T12:0${index}:01Z`;
    await reread.consumeProjection(p, new Set([task.id]));
  }
  const third = createRoutineHistory({ file, db });
  assert.equal((await third.get(task.id)).consecutiveFailures, 2);
  assert.deepEqual((await third.latest([task.id]))[task.id], { threadId: 'thread', runId: 'run-5', at: '2026-10-31T12:05:01Z', status: 'failed', consecutiveFailures: 2 });
});

test('the history route keeps its fields and reports the same count as the list', async (t) => {
  const { file, history } = await fixture(t);
  for (const [index, status] of ['failed', 'failed', 'failed', 'failed'].entries()) {
    const p = projection(status);
    p.runs[0].id = `run-${index}`;
    p.runs[0].startedAt = `2026-10-31T12:0${index}:01Z`;
    await history.consumeProjection(p, new Set([task.id]));
  }
  // Only the read route opens the subscriptions; the latest route answers from what was persisted.
  const client = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      queueMicrotask(() => onItem(tag === 'scheduledTasks.subscribe' ? { tasks: [task] } : { kind: 'snapshot', snapshot: { threads: [] } }));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    async call(tag: string) { assert.equal(tag, 'orchestration.getThreadProjection'); return {}; },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const latest = await (await fetch(`${base}/api/routine-history/latest?tasks=${encodeURIComponent(task.id)}`)).json();
  assert.deepEqual(Object.keys(latest.tasks[task.id]).sort(), ['at', 'consecutiveFailures', 'runId', 'status', 'threadId']);
  assert.equal(latest.tasks[task.id].consecutiveFailures, 4);
  const read = await (await fetch(`${base}/api/routine-history?task=${task.id}`)).json();
  assert.equal(read.consecutiveFailures, 4, 'the history card and the list use one calculation');
  assert.ok(!JSON.stringify(read).includes('PRIVATE'));
});

test('long runs whose triggering message fell out of projection.messages still record executions from userMessageId', async (t) => {
  const { history } = await fixture(t);
  const colonTask = 'scheduled-task:command:mcp:550e8400-e29b-41d4-a716-446655440000:schedule-task:nightly';
  await history.consumeProjection({
    messages: [],
    runs: [
      { id: 'run-sched', threadId: 'thread', userMessageId: `scheduled-task-message:${colonTask}:1733800000000:scheduled`, requestedAt: '2026-12-10T01:00:00Z', startedAt: '2026-12-10T01:00:01Z', status: 'completed' },
      { id: 'run-hook', threadId: 'thread', userMessageId: `scheduled-task-message:${colonTask}:webhook:delivery:relay:abc-123`, requestedAt: '2026-12-10T02:00:00Z', startedAt: '2026-12-10T02:00:01Z', status: 'completed' },
      { id: 'run-manual-user', threadId: 'thread', userMessageId: 'plain-user-msg', requestedAt: '2026-12-10T03:00:00Z', startedAt: '2026-12-10T03:00:01Z', status: 'completed' },
    ],
    turnItems: [
      { type: 'assistant_message', runId: 'run-sched', text: 'Nothing to do. (pass)' },
      { type: 'assistant_message', runId: 'run-hook', text: 'Handled event.' },
    ],
  }, new Set([colonTask]));
  const rows = (await history.get(colonTask)).rows;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.runId, r.trigger, r.status]), [
    ['run-hook', 'webhook', 'completed'],
    ['run-sched', 'scheduled', 'passed'],
  ]);
});
