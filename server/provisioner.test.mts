import assert from "node:assert/strict";
import { test } from "node:test";
import { deliverBrief, launchMain, MAIN_GONE_AFTER_MS, owesBrief, seedInstructions } from "./provisioner.mts";
import type { Bot } from "./main-bot.mts";

const bot = (extra: Partial<Bot> = {}) => ({
  slug: "helper",
  workspaceRoot: "/tmp/helper",
  name: "Helper",
  label: "",
  shape: "sphere",
  color: "teal",
  environmentId: "local",
  dataDir: "/tmp/helper",
  instructions: "## What this Bot does\n- Review code.\n",
  ...extra,
}) as Bot;

const recorder = () => {
  const saves: { slug: string; patch: unknown }[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  return {
    saves, logs, errors,
    saveBot: async (slug: string, patch: unknown) => { saves.push({ slug, patch }); },
    log: (message: string) => logs.push(message),
    error: (message: string) => errors.push(message),
  };
};

test("a valid seed is written before the field is cleared", async () => {
  const rec = recorder();
  let written = "";
  const ok = await seedInstructions(bot(), {
    writeInstructions: async (_bot, text) => { written = text; },
    saveBot: rec.saveBot, log: rec.log, error: rec.error,
  });
  assert.equal(ok, "written");
  assert.equal(written, "## What this Bot does\n- Review code.\n");
  assert.deepEqual(rec.saves, [{ slug: "helper", patch: { instructions: null } }]);
  assert.match(rec.logs[0] ?? "", /wrote instructions/u);
  assert.deepEqual(rec.errors, []);
});

test("a permanent 400 drops the seed and does not throw", async () => {
  const rec = recorder();
  const ok = await seedInstructions(bot(), {
    writeInstructions: async () => { throw Object.assign(new Error("too long"), { status: 400 }); },
    saveBot: rec.saveBot, log: rec.log, error: rec.error,
  });
  assert.equal(ok, "dropped");
  assert.deepEqual(rec.saves, [{ slug: "helper", patch: { instructions: null } }]);
  assert.match(rec.errors.join(" "), /could not write/u);
  assert.match(rec.errors.join(" "), /dropped an invalid seed|dropped an invalid instruction seed/u);
});

test("a transient write failure keeps the seed for the next tick", async () => {
  const rec = recorder();
  const ok = await seedInstructions(bot(), {
    writeInstructions: async () => { throw new Error("disk busy"); },
    saveBot: rec.saveBot, log: rec.log, error: rec.error,
  });
  assert.equal(ok, "retry", "the caller holds the Bot back so its first session doesn't miss them");
  assert.deepEqual(rec.saves, []);
  assert.match(rec.errors.join(" "), /disk busy/u);
  assert.doesNotMatch(rec.errors.join(" "), /dropped/u);
});

test("interrupted saves replay the same launch and brief command", async () => {
  let current = bot({ projectId: "project-1", brief: "Review this project" });
  let failMainSave = true;
  let failBriefSave = true;
  const receipts = new Set<string>();
  const effects: { tag: string; payload: any }[] = [];
  const attempts: { tag: string; payload: any }[] = [];
  const client = {
    call: async (tag: string, payload: any) => {
      attempts.push({ tag, payload });
      if (!receipts.has(payload.commandId)) {
        receipts.add(payload.commandId);
        effects.push({ tag, payload });
      }
    },
    dispatch(command: object) { return this.call("orchestration.dispatchCommand", command); },
  } as any;
  const saveBot = async (_slug: string, patch: any) => {
    if (patch.mainThreadId && failMainSave) { failMainSave = false; throw new Error("interrupted main save"); }
    if (patch.brief === null && failBriefSave) { failBriefSave = false; throw new Error("interrupted brief save"); }
    current = { ...current, ...patch };
  };

  await assert.rejects(launchMain(client, current, {}, undefined, saveBot), /interrupted main save/u);
  const reservedThread = (current.provisioningMain as { threadId: string }).threadId;
  await assert.rejects(launchMain(client, current, {}, undefined, saveBot), /interrupted brief save/u);
  assert.equal(current.mainThreadId, reservedThread);
  await deliverBrief(client, current, saveBot);

  assert.equal(attempts.filter(({ tag }) => tag === "orchestration.launchThread").length, 2);
  assert.equal(effects.filter(({ tag }) => tag === "orchestration.launchThread").length, 1);
  assert.equal(attempts.filter(({ payload }) => payload.type === "message.dispatch").length, 2);
  assert.equal(effects.filter(({ payload }) => payload.type === "message.dispatch").length, 1);
  assert.equal(attempts[0].payload.commandId, attempts[1].payload.commandId);
  const briefAttempts = attempts.filter(({ payload }) => payload.type === "message.dispatch");
  assert.equal(briefAttempts[0].payload.commandId, briefAttempts[1].payload.commandId);
  assert.equal(current.brief, null);
  assert.equal(current.provisioningBrief, null);
});

test("only a replayed refusal or thread conflict drops the saved command id", async () => {
  let current = bot({ projectId: "project-1" });
  const ids: { tag: string; commandId: string; threadId: string }[] = [];
  const failures: unknown[] = [];
  const client = {
    call: async (tag: string, payload: any) => {
      if (tag === "orchestration.getThreadProjection") return {};
      ids.push({ tag, commandId: payload.commandId, threadId: payload.threadId });
      if (failures.length) throw failures.shift();
    },
    dispatch(command: object) { return this.call("orchestration.dispatchCommand", command); },
  } as any;
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };
  // The real wire shape: T3 wraps the failure, and Schema.Defect keeps each inner error's class `name`.
  const t3Error = (name: string) => Object.assign(new Error(name), {
    cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2ThreadLaunchError", cause: { name: "ThreadLaunchError", cause: { name } } } }],
  });

  // A dropped connection (no cause) and a T3 error that can follow a commit both keep the id.
  for (const error of [new Error("socket closed"), t3Error("OrchestratorDispatchError")]) {
    failures.push(error);
    await assert.rejects(launchMain(client, current, {}, undefined, saveBot));
    assert.ok(current.provisioningMain);
  }
  assert.equal(new Set(ids.map(({ commandId }) => commandId)).size, 1);

  // A replayed refusal drops it, so the next attempt is a fresh command.
  failures.push(t3Error("OrchestratorCommandPreviouslyRejectedError"));
  await assert.rejects(launchMain(client, current, {}, undefined, saveBot));
  assert.equal(current.provisioningMain, null);
  await launchMain(client, current, {}, undefined, saveBot);
  assert.equal(new Set(ids.map(({ commandId }) => commandId)).size, 2);

  // Same for a brief, and one saved for thread A is not reused on thread B.
  current = bot({ projectId: "project-1", mainThreadId: "A", brief: "Hi" });
  ids.length = 0;
  failures.push(t3Error("OrchestratorCommandIdConflictError"));
  await assert.rejects(deliverBrief(client, current, saveBot));
  const retry = current.provisioningBrief as { commandId: string };
  assert.notEqual(retry.commandId, ids.at(-1)!.commandId, "a refused brief stays owed under a fresh id");
  assert.equal(owesBrief(current), true);
  current = bot({ projectId: "project-1", mainThreadId: "A", brief: "Hi", provisioningBrief: { threadId: "A", text: "Hi", commandId: "old" } });
  await deliverBrief(client, { ...current, mainThreadId: "B" }, saveBot);
  assert.equal(ids.at(-1)!.threadId, "B");
  assert.notEqual(ids.at(-1)!.commandId, "old");
});

test("a Bot that already has a thread owes only a pending or reserved brief", () => {
  assert.equal(owesBrief(bot({ mainThreadId: "t", brief: "old first task" })), false, "a leftover brief from before reservations is not resent");
  assert.equal(owesBrief(bot({ mainThreadId: "t", pendingBrief: "next" })), true);
  assert.equal(owesBrief(bot({ mainThreadId: "t", brief: "first", provisioningBrief: { threadId: "t", text: "first", commandId: "c" } })), true);
  assert.equal(owesBrief(bot({ mainThreadId: "t", brief: "first", provisioningBrief: "garbage" })), false);
});

test("the brief is reserved in the same save that records the main thread", async () => {
  let current = bot({ projectId: "project-1", brief: "First task" });
  // The launch is answered; the brief's dispatch is not.
  const client = { call: async () => {}, dispatch: async () => { throw new Error("socket closed"); } } as any;
  const saves: any[] = [];
  const saveBot = async (_slug: string, patch: any) => { saves.push(patch); current = { ...current, ...patch }; };
  await assert.rejects(launchMain(client, current, {}, undefined, saveBot), /socket closed/u);
  const recorded = saves.find((patch) => patch.mainThreadId);
  assert.deepEqual(recorded.provisioningBrief, { threadId: recorded.mainThreadId, text: "First task", commandId: recorded.provisioningBrief.commandId });
  assert.equal(owesBrief(current), true, "a brief whose dispatch never answered is still owed");
});

test("a reservation with the wrong shape is replaced", async () => {
  let current = bot({ projectId: "project-1", provisioningMain: { projectId: "project-1", threadId: 7, commandId: "old" } });
  const calls: any[] = [];
  const client = { call: async (_tag: string, payload: any) => { calls.push(payload); } } as any;
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };
  await launchMain(client, current, {}, undefined, saveBot);
  assert.notEqual(calls[0].commandId, "old");
  assert.equal(current.mainThreadId, calls[0].threadId);
});

// The wire shapes T3 sends (checked against the bundled T3 server): a replayed launch whose thread is gone fails in
// ThreadLaunchService with a bare message, and orchestration.getThreadProjection wraps ProjectionStoreThreadNotFoundError
// (its answer for a deleted thread and for one never created) in two Schema.Defect layers that keep each class name.
const launchGone = () => Object.assign(new Error("Project identity changed."), {
  cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2ThreadLaunchError", cause: { name: "ThreadLaunchError", message: "Project identity changed." } } }],
});
const projectionNotFound = (threadId: string) => Object.assign(new Error("not found"), {
  cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2GetThreadProjectionError", threadId, message: `Failed to load orchestration V2 thread ${threadId}`,
    cause: { name: "OrchestratorProjectionError", message: "Failed to load", cause: { name: "ProjectionStoreThreadNotFoundError", message: "An error has occurred" } } } }],
});

/** A fake T3 that keeps launch receipts and lets a test delete a thread, as T3 does. */
const fakeT3 = () => {
  const receipts = new Map<string, string>();
  const live = new Set<string>();
  const deleted = new Set<string>();
  const launches: { commandId: string; threadId: string }[] = [];
  const client = {
    call: async (tag: string, payload: any) => {
      if (tag === "orchestration.getThreadProjection") {
        if (!live.has(payload.threadId)) throw projectionNotFound(payload.threadId);
        return { thread: { id: payload.threadId } };
      }
      launches.push({ commandId: payload.commandId, threadId: payload.threadId });
      if (!receipts.has(payload.commandId)) { receipts.set(payload.commandId, payload.threadId); live.add(payload.threadId); return; }
      // A replay: T3 reads the committed thread back, and a deleted one is not there.
      if (deleted.has(payload.threadId)) throw launchGone();
    },
    dispatch: async () => {},
  } as any;
  return { client, live, deleted, launches, remove: (threadId: string) => { live.delete(threadId); deleted.add(threadId); } };
};

test("a main thread deleted after T3 accepted its launch and the local save failed is relaunched", async () => {
  const t3 = fakeT3();
  let current = bot({ projectId: "project-1", brief: "First task" });
  let failMainSave = true;
  const saveBot = async (_slug: string, patch: any) => {
    if (patch.mainThreadId && failMainSave) { failMainSave = false; throw new Error("disk busy"); }
    current = { ...current, ...patch };
  };
  // T3 accepts the launch; the local save that records it fails.
  await assert.rejects(launchMain(t3.client, current, {}, undefined, saveBot, () => 0), /disk busy/u);
  const first = current.provisioningMain as { threadId: string; commandId: string };
  assert.ok(first && !current.mainThreadId);
  // Someone deletes that thread in T3 before the next tick; every replay now fails.
  t3.remove(first.threadId);
  await assert.rejects(launchMain(t3.client, current, {}, undefined, saveBot, () => 5_000), /Project identity changed/u);
  assert.equal((current.provisioningMain as any).commandId, first.commandId, "one answer is not enough: a launch still running looks the same");
  assert.equal((current.provisioningMain as any).goneSince, 5_000);
  await assert.rejects(launchMain(t3.client, current, {}, undefined, saveBot, () => 5_000 + MAIN_GONE_AFTER_MS - 1));
  assert.equal((current.provisioningMain as any).commandId, first.commandId);
  // Still gone a minute later: the IDs are dropped, and the next tick launches a new main thread.
  await assert.rejects(launchMain(t3.client, current, {}, undefined, saveBot, () => 5_000 + MAIN_GONE_AFTER_MS));
  assert.equal(current.provisioningMain, null);
  await launchMain(t3.client, current, {}, undefined, saveBot, () => 5_000 + MAIN_GONE_AFTER_MS + 5_000);
  assert.ok(current.mainThreadId && current.mainThreadId !== first.threadId);
  assert.deepEqual([...t3.live], [current.mainThreadId], "exactly one live main thread");
  assert.equal(current.brief, null, "the brief went to the new thread");
});

test("a failed launch whose thread T3 can read keeps its IDs however long it fails", async () => {
  const t3 = fakeT3();
  let current = bot({ projectId: "project-1" });
  const saveBot = async (_slug: string, patch: any) => {
    if (patch.mainThreadId) throw new Error("disk busy");
    current = { ...current, ...patch };
  };
  await assert.rejects(launchMain(t3.client, current, {}, undefined, saveBot, () => 0));
  const first = current.provisioningMain as { commandId: string };
  // A launch that committed but failed to read back: the thread is live, so a new launch would be a second main thread.
  const failing = { ...t3.client, call: async (tag: string, payload: any) => tag === "orchestration.launchThread" ? Promise.reject(launchGone()) : t3.client.call(tag, payload) };
  for (const now of [5_000, 5_000 + MAIN_GONE_AFTER_MS, 10 * MAIN_GONE_AFTER_MS]) {
    await assert.rejects(launchMain(failing, current, {}, undefined, saveBot, () => now));
    assert.deepEqual(current.provisioningMain, first);
  }
});

test("a thread check that times out after a failed launch ends the tick and keeps the launch's IDs (#164)", async () => {
  const { T3TimeoutError } = await import("./t3rpc.mts");
  const t3 = fakeT3();
  let current = bot({ projectId: "project-1" });
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };
  const stalled = { ...t3.client, call: async (tag: string) => Promise.reject(tag === "orchestration.launchThread" ? new Error("socket closed") : new T3TimeoutError("no answer")) };
  await assert.rejects(launchMain(stalled, current, {}, undefined, saveBot), { name: "T3TimeoutError" });
  assert.ok(current.provisioningMain, "the IDs stay reserved for the replay");
});

test("a thread that shows up after T3 first missed it keeps its IDs", async () => {
  let current = bot({ projectId: "project-1", provisioningMain: { projectId: "project-1", threadId: "T", commandId: "C" } });
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };
  // The launch is still running in T3, so its thread is not there yet, and a reading error proves nothing.
  const failing = (read: () => Promise<unknown>) => ({ call: async (tag: string) => tag === "orchestration.launchThread" ? Promise.reject(new Error("socket closed")) : read() }) as any;
  await assert.rejects(launchMain(failing(() => Promise.reject(projectionNotFound("T"))), current, {}, undefined, saveBot, () => 0));
  assert.equal((current.provisioningMain as any).goneSince, 0);
  await assert.rejects(launchMain(failing(() => Promise.reject(new Error("socket closed"))), current, {}, undefined, saveBot, () => MAIN_GONE_AFTER_MS));
  assert.equal((current.provisioningMain as any).commandId, "C", "an unreadable answer is not \"gone\"");
  await assert.rejects(launchMain(failing(() => Promise.resolve({})), current, {}, undefined, saveBot, () => 2 * MAIN_GONE_AFTER_MS));
  assert.deepEqual(current.provisioningMain, { projectId: "project-1", threadId: "T", commandId: "C" });
});

test("the grace minute starts when T3 says the thread is gone, and a name in a message is not that answer", async () => {
  let current = bot({ projectId: "project-1", provisioningMain: { projectId: "project-1", threadId: "T", commandId: "C" } });
  const saveBot = async (_slug: string, patch: any) => { current = { ...current, ...patch }; };
  let time = 0;
  // The launch takes a while to fail; the clock is read after the projection answers, not when the launch started.
  const client = (read: () => Promise<unknown>) => ({ call: async (tag: string) => {
    if (tag === "orchestration.launchThread") { time += MAIN_GONE_AFTER_MS; throw launchGone(); }
    return read();
  } }) as any;
  const mentioned = Object.assign(new Error("x"), { cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2GetThreadProjectionError", message: "ProjectionStoreThreadNotFoundError" } }] });
  await assert.rejects(launchMain(client(() => Promise.reject(mentioned)), current, {}, undefined, saveBot, () => time));
  assert.equal((current.provisioningMain as any).goneSince, undefined, "only an error class name counts");
  await assert.rejects(launchMain(client(() => Promise.reject(projectionNotFound("T"))), current, {}, undefined, saveBot, () => time));
  assert.equal((current.provisioningMain as any).goneSince, 2 * MAIN_GONE_AFTER_MS);
});

// A stub T3: answers the HTTP routes and pings, and answers each RPC unless `hang` says to leave it unanswered.
async function stubT3(hang: (tag: string, payload: any) => boolean) {
  const { createServer } = await import("node:http");
  const { WebSocketServer } = await import("ws");
  const requests: { tag: string; payload: any }[] = [];
  const projects: { id: string; workspaceRoot: string; title: string }[] = [];
  let connections = 0;
  const http = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/auth/websocket-ticket/rpc") res.end(JSON.stringify({ ticket: "t" }));
    else if (req.url === "/api/projects") res.end(JSON.stringify({ projects }));
    else { res.statusCode = 404; res.end("{}"); }
  });
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (ws) => {
    connections++;
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
      if (msg._tag !== "Request") return;
      requests.push({ tag: msg.tag, payload: msg.payload });
      if (msg.payload?.type === "project.create") projects.push({ id: msg.payload.projectId, workspaceRoot: msg.payload.workspaceRoot, title: msg.payload.title });
      if (!hang(msg.tag, msg.payload)) ws.send(JSON.stringify({ _tag: "Exit", requestId: msg.id, exit: { _tag: "Success", value: {} } }));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`, requests, connections: () => connections,
    close: async () => { for (const ws of wss.clients) ws.terminate(); wss.close(); http.closeAllConnections(); await new Promise((resolve) => http.close(resolve)); },
  };
}

test("a T3 call that never answers times out, and the next tick reconnects and replays the same launch (#164)", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { startProvisioner } = await import("./provisioner.mts");
  const root = await mkdtemp(`${tmpdir()}/threebot-provisioner-`);
  // T3 takes the first launch but never answers it, like a T3 that stalls while its socket stays healthy.
  let launches = 0;
  const t3 = await stubT3((tag) => tag === "orchestration.launchThread" && ++launches === 1);
  let current = bot({ workspaceRoot: root, instructions: undefined });
  const provisioner = startProvisioner({
    t3Url: t3.url, token: "x", intervalMs: 60_000, callTimeoutMs: 300,
    listBots: async () => [current],
    saveBot: async (_slug, patch) => { current = { ...current, ...patch } as Bot; },
    getSettings: async () => ({}),
  });
  t.after(async () => { provisioner.stop(); await t3.close(); await rm(root, { recursive: true, force: true }); });

  // runNow waits out the first tick (which T3 never answers) and then runs one more.
  const bounded = (p: Promise<void>) => Promise.race([p.then(() => "done"), new Promise((resolve) => setTimeout(resolve, 3000, "hung").unref())]);
  assert.equal(await bounded(provisioner.runNow()), "done", "runNow must not wait on a call T3 never answers");
  assert.ok(t3.connections() >= 2, "the next tick opens a new connection");
  const sent = t3.requests.filter((r) => r.tag === "orchestration.launchThread").map((r) => `${r.payload.threadId}/${r.payload.commandId}`);
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1], "the retry replays the same thread and command IDs, so T3 cannot make a second main thread");
  assert.ok(!t3.requests.some((r) => r.tag === "orchestration.getThreadProjection"), "a timeout does not ask about the thread on a socket that stopped answering");
  assert.equal(current.mainThreadId, t3.requests.find((r) => r.tag === "orchestration.launchThread")!.payload.threadId);
});

test("provisioner skips Bots active on another machine so synced Bots are never clobbered", async (t) => {
  const { startProvisioner } = await import("./provisioner.mts");
  const t3 = await stubT3(() => false);
  const remoteBot = bot({
    slug: "nas-ops",
    projectId: "proj-on-nas",
    mainThreadId: "thread-on-nas",
    environmentId: "env-nas",
    activeEnvironmentId: "env-nas",
    instructions: undefined,
  });
  let saves = 0;
  const provisioner = startProvisioner({
    t3Url: t3.url, token: "x", intervalMs: 60_000,
    localEnvironmentId: async () => "env-m5",
    listBots: async () => [remoteBot],
    saveBot: async () => { saves++; },
    getSettings: async () => ({}),
  });
  t.after(async () => { provisioner.stop(); await t3.close(); });
  await provisioner.runNow();
  assert.equal(saves, 0, "must not overwrite projectId or mainThreadId of a Bot active on another machine");
  assert.equal(t3.requests.length, 0, "must not create a local project or launch a local thread for a remote Bot");
});

test("a T3 restart is logged once, backs the ticks off, and recovers with one line, without wedging", async (t) => {
  const { startProvisioner } = await import("./provisioner.mts");
  let clock = 1_800_000_000_000;
  let down = true;
  let connects = 0, closes = 0, projectsAsked = 0;
  const logs: string[] = [];
  const refused = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3773"), { code: "ECONNREFUSED" }) });
  const fake = () => ({
    ws: { addEventListener() {} },
    async connect() { connects++; if (down) throw refused(); },
    async http(path: string) {
      if (path !== "/api/projects") throw new Error(`unexpected ${path}`);
      projectsAsked++;
      if (down) throw Object.assign(new Error("HTTP 503 /api/projects"), { body: "starting" });
      return { projects: [] };
    },
    async call() { return {}; },
    close() { closes++; },
  });
  const provisioner = startProvisioner({
    t3Url: "http://127.0.0.1:1", token: "x", intervalMs: 5_000, maxBackoffMs: 30_000,
    listBots: async () => [], saveBot: async () => {}, getSettings: async () => ({}),
    createClient: fake as any, log: (line) => logs.push(line), now: () => clock,
  });
  t.after(() => provisioner.stop());
  // The start tick and a forced one (runNow ignores the backoff).
  await provisioner.runNow();
  assert.equal(connects, 2);
  assert.equal(closes, 2, "a socket that failed to open is closed at once");
  // 55 s of 1 s timer ticks while T3 is down: backed off (20, 30 s after two failures), and one log line a minute.
  for (let i = 0; i < 55; i++) { clock += 1_000; await provisioner.poll(); }
  assert.ok(connects <= 4, `ticks back off while T3 is down, got ${connects} connects`);
  assert.equal(logs.filter((line) => line.includes("unreachable")).length, 1, logs.join("\n"));
  assert.match(logs[0]!, /\[provisioner\] T3 unreachable: fetch failed/);
  // T3 is back: within the backoff the next tick reconnects, says so once, and carries on.
  down = false;
  for (let i = 0; i < 31 && projectsAsked === 0; i++) { clock += 1_000; await provisioner.poll(); }
  assert.equal(projectsAsked, 1);
  assert.match(logs.at(-1)!, /\[provisioner\] T3 reachable again after \d+ failed ticks/);
  // Back to normal cadence: the next tick runs without any backoff.
  clock += 5_000;
  await provisioner.poll();
  assert.equal(projectsAsked, 2);
});
