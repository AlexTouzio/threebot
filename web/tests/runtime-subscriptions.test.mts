import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The runtime's idle cost, measured through real React hooks and the real store: what Work opens with
// many idle Bots, how views share one stream per conversation and per machine, and what stays retained.
// Only the T3 transports and the gateway's preview batch are mocked.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://runtime-subscriptions.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "localStorage", "location", "requestAnimationFrame", "cancelAnimationFrame"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.fetch = () => new Promise<Response>(() => {});
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "runtime-subscriptions-entry", resolveId: (id) => id.endsWith("virtual:runtime-subscriptions") ? "\0runtime-subscriptions" : undefined,
    load: (id) => id === "\0runtime-subscriptions" ? `
      export { createElement, act, StrictMode } from "react";
      export { createRoot } from "react-dom/client";
      export { useWorkOverview } from ${JSON.stringify(`${src}components/useWorkOverview.ts`)};
      export { planWorkWatch } from ${JSON.stringify(`${src}lib/workWatch.ts`)};
      export { watchProviderData } from ${JSON.stringify(`${src}lib/providerData.ts`)};
      export { createStreamHub } from ${JSON.stringify(`${src}lib/streamHub.ts`)};
      export { runtimeWork, useRuntimeWork, runtimeWorkStats, IDLE_RUNTIME_WORK } from ${JSON.stringify(`${src}lib/runtimeApi.ts`)};
      export { syncRemoteShells, subscriptionStats, watchThread, retryThread, resubscribeThreads } from ${JSON.stringify(`${src}store/threadsSlice.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { api } from ${JSON.stringify(`${src}lib/api.ts`)};
      export { t3, environmentT3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:runtime-subscriptions", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(join(tmpdir(), "bot-runtime-subscriptions-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const {
  createElement: h, act, StrictMode, createRoot, useWorkOverview, planWorkWatch, watchProviderData, createStreamHub, runtimeWork, useRuntimeWork, runtimeWorkStats, IDLE_RUNTIME_WORK,
  syncRemoteShells, subscriptionStats, watchThread, resubscribeThreads, useApp, api, t3, environmentT3,
} = await import(pathToFileURL(file).href);
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true, force: true }); });

type Stream = { tag: string; payload: Record<string, unknown>; push: (value: unknown) => void; cancelled: boolean; live: boolean; fail: (error: Error) => void };
type Transport = { streams: Stream[]; calls: { tag: string; payload: Record<string, unknown> }[]; hooks: Set<() => void>; reconnect: () => void };
/** A transport that records every stream and call; `live` is what T3Client reports for a sent stream. */
function mock(client): Transport {
  const transport: Transport = { streams: [], calls: [], hooks: new Set(), reconnect: () => { for (const hook of [...transport.hooks]) hook(); } };
  client.connect = () => {};
  client.onState = () => () => {};
  client.onReconnect = (fn: () => void) => { transport.hooks.add(fn); return () => transport.hooks.delete(fn); };
  client.stream = (tag: string, payload: Record<string, unknown>, push: (value: unknown) => void) => {
    let fail: (error: Error) => void = () => {};
    const done = new Promise<void>((_, reject) => { fail = reject; });
    done.catch(() => {});
    const stream: Stream = { tag, payload, push, cancelled: false, live: true, fail };
    transport.streams.push(stream);
    return { done, live: () => stream.live && !stream.cancelled, cancel: () => { stream.cancelled = true; } };
  };
  client.call = async (tag: string, payload: Record<string, unknown>) => {
    transport.calls.push({ tag, payload });
    if (tag === "orchestration.getThreadFamily" || tag === "orchestration.getArchivedShellSnapshot") return { threads: [] };
    return {};
  };
  return transport;
}
const open = (transport: Transport, tag = "orchestration.subscribeThread") => transport.streams.filter((stream) => stream.tag === tag && !stream.cancelled);
const opened = (transport: Transport, tag = "orchestration.subscribeThread") => transport.streams.filter((stream) => stream.tag === tag);
const called = (transport: Transport, tag: string) => transport.calls.filter((call) => call.tag === tag);

const PEER = "peer-env";
const hours = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
const shell = (id: string, extra: Record<string, unknown> = {}) => ({
  id, projectId: "project", title: id, status: "idle", activityRunStatus: null, activeRunId: null, latestRunId: "run", latestRunStartedAt: hours(3), latestRunRequestedAt: hours(3), latestRunCompletedAt: hours(2),
  modelSelection: { instanceId: "codex", model: "gpt" }, runtimeMode: "full-access", pendingRuntimeRequest: null, latestVisibleMessage: null, latestUserMessageAt: hours(3),
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id }, archivedAt: null, updatedAt: hours(2), lastVisitedAt: hours(1), ...extra,
});
const BOTS = 100;
const bot = (i: number) => ({ slug: `bot-${i}`, name: `Bot ${i}`, projectId: "project", mainThreadId: `main-${i}`, shape: "blob", color: "blue", createdAt: "2026-01-01", workspaceRoot: "/fixture" });
/** A roster of idle Bots: each main thread finished a run hours ago and its reply was read. */
function idleRoster(extraThreads: Record<string, unknown> = {}) {
  const bots = Object.fromEntries(Array.from({ length: BOTS }, (_, i) => [`bot-${i}`, bot(i)]));
  const threads = Object.fromEntries(Array.from({ length: BOTS }, (_, i) => [`main-${i}`, shell(`main-${i}`)]));
  // The roster's own preview batch already covers every main thread; none reports delegated work.
  const previews: Record<string, Record<string, unknown>> = Object.fromEntries(Array.from({ length: BOTS }, (_, i) => [`main-${i}`, { kind: "text", role: "assistant", text: "Done", at: hours(2) }]));
  return { bots, threads: { ...threads, ...extraThreads }, previews };
}

let local: Transport, peer: Transport, previewReads: Record<string, string>[], previewAnswers: Record<string, unknown>;
let root, host, rows: unknown[];
function Probe({ open: isOpen }: { open: boolean }) { rows = useWorkOverview(isOpen); return null; }
const render = (isOpen: boolean) => act(async () => root.render(h(Probe, { open: isOpen })));

beforeEach(() => {
  local = mock(t3);
  peer = mock(environmentT3(PEER));
  previewReads = [];
  previewAnswers = {};
  api.threadPreviews = async (stamps: Record<string, string>) => {
    previewReads.push(stamps);
    return Object.fromEntries(Object.keys(stamps).flatMap((id) => previewAnswers[id] ? [[id, previewAnswers[id]]] : []));
  };
  useApp.setState({
    bots: {}, threads: {}, threadData: {}, previews: {}, tasks: [], routineAlerts: {}, threadGroups: {}, archivedThreads: {}, historicalBots: {},
    connection: "open", offline: false,
    // One other machine is paired, and it is not even online.
    machines: [
      { environmentId: "local-env", label: "This Mac", local: true, status: "online", route: "local", paired: true, lastSeenAt: null, t3Version: null, threebotVersion: null, laptop: false, lastError: null },
      { environmentId: PEER, label: "Studio", local: false, status: "unreachable", route: "direct", paired: true, lastSeenAt: null, t3Version: null, threebotVersion: null, laptop: false, lastError: null },
    ],
  });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  syncRemoteShells([]);
});

test("the hub keeps one stream per key, hooks a transport only while it carries one, and reopens only dead streams", () => {
  const transport = mock({});
  const client = { onReconnect: (fn: () => void) => { transport.hooks.add(fn); return () => transport.hooks.delete(fn); } };
  const hub = createStreamHub();
  let reconnected = 0;
  const spec = { client, data: { n: 1 }, open: () => ({ cancel() {}, done: new Promise<void>(() => {}), live: () => true }), reconnected: () => { reconnected++; } };
  const a = hub.retain("k", spec), b = hub.retain("k", spec), c = hub.retain("other", spec);
  assert.equal(a.fresh, true); assert.equal(b.fresh, false); assert.equal(a.entry, b.entry);
  assert.deepEqual(hub.stats(), { active: 2, opened: 2, reconnectHooks: 1 }, "two keys, two wire streams, one hook for their transport");
  transport.reconnect();
  assert.equal(hub.stats().opened, 2, "a live stream is not opened twice after a reconnect");
  assert.equal(reconnected, 2, "each stream's own reconnect work still runs");
  a.release(); a.release();
  assert.equal(hub.get("k")?.refs, 1, "a second release of one lease is a no-op");
  b.release(); c.release();
  assert.deepEqual(hub.stats(), { active: 0, opened: 2, reconnectHooks: 0 }, "idle: no stream and no reconnect hook left");
  assert.equal(transport.hooks.size, 0);
  const quiet = hub.retain("self", { client, data: { n: 0 }, reconnect: false, open: () => ({ cancel() {}, done: new Promise<void>(() => {}), live: () => false }) });
  assert.equal(transport.hooks.size, 0, "a caller that resubscribes itself gets no hook");
  hub.reopenDead();
  assert.equal(quiet.entry.opens, 2, "reopenDead replaces a stream that is no longer live");
  hub.drop("self"); quiet.release();
  assert.equal(hub.size, 0);
});

test("with Work closed, 100 idle Bots and an offline peer open no conversation stream and read no family", async () => {
  useApp.setState(idleRoster());
  await render(false);
  await render(false);
  assert.equal(opened(local).length, 0, "no subscribeThread for idle Bots");
  assert.equal(opened(peer).length, 0);
  assert.equal(called(local, "orchestration.getThreadFamily").length, 0, "no family reads with Work closed");
  assert.equal(previewReads.length, 0, "every main thread is covered by the roster's preview: nothing to probe");
  assert.equal(subscriptionStats().threads.active, 0);
  assert.equal(subscriptionStats().threads.reconnectHooks, 0, "no reconnect hook is held for idle work");
});

test("opening Work with the same idle roster still opens nothing and reads only families active today", async () => {
  const roster = idleRoster();
  // Half the roster has been quiet for days: Work lists no outcome of theirs, so their families are not read.
  for (let i = 0; i < BOTS / 2; i++) roster.threads[`main-${i}`] = shell(`main-${i}`, { updatedAt: hours(72), latestRunCompletedAt: hours(72) });
  useApp.setState(roster);
  await render(true);
  const families = called(local, "orchestration.getThreadFamily").map((call) => call.payload.threadId).sort();
  assert.equal(families.length, BOTS / 2, "one family read per root active within the day, once");
  await render(true);
  assert.equal(called(local, "orchestration.getThreadFamily").length, BOTS / 2, "a re-render reads nothing again");
  // Finished runs read as done rows: Work watches them while open, as it always did, and lets go when closed.
  assert.equal(open(local).length, BOTS / 2);
  await render(false);
  assert.equal(open(local).length, 0, "closing Work releases every stream it opened");
  assert.equal(subscriptionStats().threads.active, 0);
});

test("a conversation the preview says delegated work is the only one watched, until its delegation finishes", async () => {
  const roster = idleRoster();
  roster.previews["main-7"] = { ...roster.previews["main-7"], remoteWork: { kind: "active" } };
  useApp.setState(roster);
  await render(false);
  assert.deepEqual(open(local).map((stream) => stream.payload.threadId), ["main-7"], "exactly one stream: the delegating conversation");
  const [stream] = open(local);
  const child = { id: "agent", title: "Remote task", status: "running", childThreadId: null, remoteChild: { environmentId: "linked-env", threadId: "far" }, result: null, startedAt: hours(1), completedAt: null, updatedAt: hours(1) };
  await act(async () => stream.push({ kind: "snapshot", projection: { thread: shell("main-7"), runs: [], turnItems: [], runtimeRequests: [], subagents: [child] } }));
  const key = "environment:linked-env:far";
  assert.ok(rows.some((row: { id: string; group: string }) => row.id === key && row.group === "working"), "the delegated task counts as the Bot's work");
  // A stale preview no longer decides: the live projection keeps it while the delegation works.
  useApp.setState((s) => ({ previews: { ...s.previews, "main-7": { ...s.previews["main-7"], remoteWork: undefined } } }));
  await render(false);
  assert.equal(open(local).length, 1, "still watched while the projection shows it working");
  await act(async () => stream.push({ kind: "event", sequence: 2, event: { type: "subagent.updated", payload: { ...child, status: "completed", completedAt: hours(0), updatedAt: hours(0) } } }));
  await render(false);
  assert.equal(open(local).length, 0, "the finished delegation lets the conversation go");
  assert.equal(called(local, "orchestration.getThreadFamily").length, 1, "only the watched conversation's subagents asked for its family");
});

test("other conversations are probed in batched preview reads, asked again only when their stamp moves", async () => {
  const forks = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`fork-${i}`, shell(`fork-${i}`, { lineage: { parentThreadId: "main-0", relationshipToParent: "fork", rootThreadId: "main-0" } })]));
  useApp.setState(idleRoster(forks));
  previewAnswers["fork-42"] = { kind: "text", role: "assistant", text: "Sent", at: hours(2), remoteWork: { kind: "active" } };
  await render(false);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  await render(false);
  assert.deepEqual(previewReads.map((stamps) => Object.keys(stamps).length), [50, 50, 20], "120 conversations, three batched reads");
  assert.ok(!previewReads.some((stamps) => Object.keys(stamps).some((id) => id.startsWith("main-"))), "main threads ride the roster's batch");
  assert.deepEqual(open(local).map((stream) => stream.payload.threadId), ["fork-42"], "only the conversation holding delegated work is watched");
  await render(false);
  assert.equal(previewReads.length, 3, "unchanged stamps are not asked again");
  useApp.setState((s) => ({ threads: { ...s.threads, "fork-3": { ...s.threads["fork-3"], updatedAt: hours(0.5) } } }));
  await render(false);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  assert.deepEqual(previewReads.slice(3).map((stamps) => Object.keys(stamps)), [["fork-3"]], "a moved conversation is asked alone");
});

test("without any other machine Work closed reads nothing at all, and an offline session reads nothing open", async () => {
  useApp.setState({ ...idleRoster(), machines: [{ environmentId: "local-env", label: "This Mac", local: true, status: "online", route: "local", paired: true, lastSeenAt: null, t3Version: null, threebotVersion: null, laptop: false, lastError: null }] });
  await render(false);
  assert.equal(opened(local).length + previewReads.length + called(local, "orchestration.getThreadFamily").length, 0);
  useApp.setState({ connection: "closed" });
  await render(true);
  assert.equal(opened(local).length + called(local, "orchestration.getThreadFamily").length, 0);
});

test("a directly paired machine has one shell stream, shared with Work, restored on reconnect only if dead", async () => {
  const machines = useApp.getState().machines.map((machine) => machine.local ? machine : { ...machine, status: "online" });
  useApp.setState({ ...idleRoster(), machines });
  syncRemoteShells(machines);
  syncRemoteShells(machines);
  await render(true);
  assert.equal(opened(peer, "orchestration.subscribeShell").length, 1, "the store's stream is the only one: Work opens none of its own");
  const [stream] = opened(peer, "orchestration.subscribeShell");
  assert.equal(stream.payload.omitIdleSubagents, true);
  // The peer's own ids under scoped keys, as its shell sends them; Work scopes their lineage to own them.
  const ask = { ...shell("ask"), pendingRuntimeRequest: { id: "req", kind: "approval", blocking: true }, status: "running", delegatedFrom: { environmentId: "local-env", threadId: "main-3" } };
  await act(async () => stream.push({ kind: "snapshot", snapshot: { projects: [], threads: [ask, shell("gone")] } }));
  const key = `environment:${PEER}:ask`;
  assert.equal(useApp.getState().threads[key].id, "ask");
  const row = rows.find((candidate: { id: string }) => candidate.id === key) as { group: string; bot: { slug: string } } | undefined;
  assert.equal(row?.group, "needs", "the peer's request counts for the Bot that delegated it");
  assert.equal(row?.bot.slug, "bot-3");
  assert.equal(called(peer, "orchestration.getArchivedShellSnapshot").length, 1, "archived rows are read once per snapshot, by the store");
  // A snapshot after a reconnect is authoritative for that machine's listed threads.
  await act(async () => stream.push({ kind: "snapshot", snapshot: { projects: [], threads: [ask] } }));
  assert.equal(useApp.getState().threads[`environment:${PEER}:gone`], undefined, "a thread gone while disconnected leaves");
  peer.reconnect();
  assert.equal(opened(peer, "orchestration.subscribeShell").length, 1, "a live stream survives the reconnect");
  stream.live = false;
  peer.reconnect();
  assert.equal(opened(peer, "orchestration.subscribeShell").length, 2, "a dead one is reopened once");
  syncRemoteShells(machines.filter((machine) => machine.local));
  assert.equal(open(peer, "orchestration.subscribeShell").length, 0, "an unpaired machine's stream is cancelled");
  assert.equal(subscriptionStats().shells.reconnectHooks, 0, "and its reconnect hook removed");
});

test("transcript views of one conversation share one stream; another machine's reconnect reopens only dead ones", async () => {
  const remote = `environment:${PEER}:chat`;
  const releaseA = watchThread(remote), releaseB = watchThread(remote);
  assert.equal(opened(peer).length, 1, "two views, one stream");
  assert.equal(peer.hooks.size, 1);
  peer.reconnect();
  assert.equal(opened(peer).length, 1, "live: kept");
  opened(peer)[0].live = false;
  peer.reconnect();
  assert.equal(opened(peer).length, 2, "dead: reopened");
  assert.equal(opened(peer)[1].payload.threadId, "chat");
  releaseA();
  assert.equal(open(peer).length, 1);
  releaseB();
  assert.equal(open(peer).length, 0, "the last view cancels it");
  assert.equal(peer.hooks.size, 0, "and no reconnect hook outlives it");
  // This machine's streams wait for the session to come back: resubscribeThreads restores dead ones only.
  const release = watchThread("here");
  assert.equal(local.hooks.size, 0);
  resubscribeThreads();
  assert.equal(opened(local).length, 1);
  opened(local)[0].live = false;
  resubscribeThreads();
  assert.equal(opened(local).length, 2);
  release();
});

test("runtime work: views share one stream per conversation, survive StrictMode, and idle state stays bounded", async () => {
  function View({ id }: { id: string }) { useRuntimeWork(id); return null; }
  await act(async () => root.render(h(StrictMode, null, h(View, { id: "w-0" }), h(View, { id: "w-0" }))));
  assert.equal(open(local).length, 1, "two views of one conversation hold one work stream");
  assert.equal(runtimeWorkStats().streams, 1);
  const hooks = local.hooks.size;
  assert.equal(hooks, 1, "one reconnect hook for the transport");
  local.reconnect();
  assert.equal(open(local).length, 1, "a live work stream is not reopened");
  for (let i = 1; i <= 30; i++) await act(async () => root.render(h(View, { id: `w-${i}` })));
  await act(async () => root.render(null));
  assert.equal(open(local).length, 0, "nothing viewed, nothing streamed");
  assert.equal(local.hooks.size, 0);
  const stats = runtimeWorkStats();
  assert.equal(stats.viewed, 0);
  assert.ok(stats.retained <= IDLE_RUNTIME_WORK, `idle conversations retained: ${stats.retained} <= ${IDLE_RUNTIME_WORK}`);
  // The most recently left conversations are the ones kept, for an instant reopen.
  assert.equal(runtimeWork("w-30"), runtimeWork("w-30"));
  assert.ok(runtimeWorkStats().retained <= IDLE_RUNTIME_WORK + 1);
});

test("planWorkWatch: offline, peerless-closed and archived conversations plan nothing", () => {
  const threads = { a: shell("a", { status: "running", activeRunId: "run", activityRunStatus: "running" }), b: shell("b", { archivedAt: hours(1) }) };
  const base = { open: true, online: true, peers: true, threads, roots: new Map([["a", {}], ["b", {}]]), previewed: () => true, delegates: new Map(), agents: new Map(), routes: new Map(), remoteWork: () => ({ kind: "active" }), owned: () => true, now: Date.now() };
  assert.deepEqual([...planWorkWatch(base).watch], ["a"], "archived work is never watched");
  assert.equal(planWorkWatch({ ...base, online: false }).watch.size, 0);
  assert.equal(planWorkWatch({ ...base, open: false, peers: false }).watch.size, 0);
  assert.equal(planWorkWatch({ ...base, owned: () => false }).watch.size, 0, "another Bot's work, or nobody's, is not watched");
  const linked = { ...base, threads: { c: shell("c", { environmentId: "linked-env" }) }, routes: new Map([["linked-env", "linked"]]) };
  assert.equal(planWorkWatch(linked).watch.size, 0, "a linked machine's conversations are not streamed directly");
});

test("provider consumers share reads and a stream per machine, rejecting stale responses after reconnect", async () => {
  const values: unknown[] = [];
  const first = watchProviderData(value => values.push(value), assert.fail);
  const old = open(local, "subscribeServerConfig")[0];
  old.push({ type: "snapshot", config: "first" });
  const second = watchProviderData(value => values.push(value), assert.fail);
  const other = watchProviderData(() => {}, assert.fail, "environment:peer-env:main");
  assert.equal(open(local, "subscribeServerConfig").length, 1);
  assert.equal(called(local, "server.getConfig").length, 1);
  assert.equal(open(peer, "subscribeServerConfig").length, 1);
  local.reconnect();
  old.push({ type: "providerStatuses", payload: "stale" });
  first();
  open(local, "subscribeServerConfig")[0].push({ type: "providerStatuses", payload: "second" });
  await Promise.resolve();
  assert.deepEqual(values, ["first", "first", "second"]);
  second(); other();
  assert.equal(open(local, "subscribeServerConfig").length + open(peer, "subscribeServerConfig").length, 0);
});
