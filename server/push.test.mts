import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateVAPIDKeys, WebPushError } from "web-push";
import { createPushNotifier, createPushStore, pushTopic, usableSubject, type PushPreview } from "./push.mts";
import { isSilentRoutinePass } from "../shared/routine-pass.mts";
import { latestPreview } from "./thread-meta.mts";

const keys = generateVAPIDKeys();
/** Pushes render their Bot's embedded icon first, so wait for them rather than for one tick. */
const until = async (check: () => boolean) => { for (let i = 0; i < 400 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5)); };
const subscription = {
  endpoint: "https://push.example/sub/1",
  keys: { p256dh: "p256dh-value-1234567890", auth: "auth-value-1234" },
};

test("push subscriptions dedupe, unsubscribe and remove a gone endpoint", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const sent: string[] = [];
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async (_subscription, payload) => { sent.push(payload); },
  });
  assert.equal(await store.publicKey(), keys.publicKey);
  assert.equal((await store.subscribe(subscription)).ok, true);
  assert.equal((await store.subscribe(subscription)).ok, true);
  assert.equal((await store.subscribe({ endpoint: "not a url", keys: subscription.keys })).ok, false);
  assert.equal(await store.devices(), 1);
  const result = await store.send({ title: "Bot", body: "Finished", tag: "bot", url: "/?bot=bot", bot: "bot" });
  assert.equal(result.sent, 1);
  assert.match(sent[0]!, /"body":"Finished"/u);

  const gone = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async () => { throw new WebPushError("gone", 410, {} as any, "", subscription.endpoint); },
  });
  await gone.subscribe(subscription);
  const removed = await gone.send({ title: "Bot", body: "Finished", tag: "bot", url: "/", bot: "bot" });
  assert.equal(removed.removed, 1);
  assert.equal((await gone.unsubscribe(subscription.endpoint)).subscriptions, 0);
  assert.equal(await gone.devices(), 0);
});

test("each push carries an RFC 8030 topic: the tag when it fits, a hash otherwise", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const topics: Array<string | undefined> = [];
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async (_subscription, _payload, options) => { topics.push(options?.topic); },
  });
  assert.equal((await store.subscribe(subscription)).ok, true);
  await store.send({ title: "Bot", body: "Finished", tag: "alpha", url: "/?bot=alpha", bot: "alpha" });
  await store.send({ title: "Bot", body: "Waiting", tag: "waiting:alpha:thread-1", url: "/?bot=alpha&thread=thread-1", bot: "alpha" });
  assert.equal(topics[0], "alpha");
  assert.equal(topics[1], pushTopic("waiting:alpha:thread-1"));
  assert.match(topics[1]!, /^[A-Za-z0-9_-]{32}$/u);
  assert.equal(pushTopic("a".repeat(40)).length, 32);
  assert.equal(pushTopic("a".repeat(40)), pushTopic("a".repeat(40)));
});

test("a targeted send reaches only the endpoint that asked", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const delivered: string[] = [];
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async (target) => { delivered.push(target.endpoint); },
  });
  const other = { ...subscription, endpoint: "https://fcm.googleapis.com/wp/other" };
  assert.equal((await store.subscribe(subscription)).ok, true);
  assert.equal((await store.subscribe(other)).ok, true);
  const payload = { title: "Threebot", body: "Test notification", tag: "test:notification", url: "/" };
  assert.equal((await store.send(payload, { endpoint: subscription.endpoint })).sent, 1);
  assert.deepEqual(delivered, [subscription.endpoint]);
  assert.equal((await store.send(payload, { endpoint: "https://fcm.googleapis.com/wp/missing" })).sent, 0);
  assert.deepEqual(delivered, [subscription.endpoint]);
  assert.equal((await store.send(payload)).sent, 2);
  assert.deepEqual(delivered, [subscription.endpoint, subscription.endpoint, other.endpoint]);
});

test("the notifier ignores the first snapshot and pushes completions and requests", async () => {
  let handler: any = null;
  let cancelled = false;
  const client = {
    stream(_tag: string, _payload: unknown, onItem: (event: any) => void) {
      handler = onItem;
      return { done: new Promise<void>(() => {}), cancel: () => { cancelled = true; } };
    },
  };
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: true, hidden: false };
  const sent: any[] = [];
  const notifier = createPushNotifier({
    connect: async () => client as any,
    bots: async () => [bot as any],
    send: async (payload) => { sent.push(payload); },
    retryMs: 60_000,
    log: () => {},
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(handler);
  handler!({ kind: "snapshot", snapshot: { threads: [{ id: "thread-1", projectId: "project", status: "running", activityRunStatus: "running", pendingRuntimeRequest: null }] } });
  handler!({ kind: "thread.updated", thread: { id: "thread-1", projectId: "project", status: "completed", activityRunStatus: "completed", pendingRuntimeRequest: null, updatedAt: "2026-11-10T10:00:00.000Z" } });
  await until(() => sent.length === 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body, "Finished");
  handler!({ kind: "thread.updated", thread: { id: "thread-1", projectId: "project", status: "waiting", activityRunStatus: "waiting", pendingRuntimeRequest: { id: "request-1" } } });
  await until(() => sent.length === 2);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].body, "Waiting for you");
  assert.equal(sent[0].tag, "alpha");
  assert.match(sent[0].icon, /^\/api\/bots\/alpha\/avatar\.png\?v=[\w-]{12}$/);
  assert.match(sent[0].badge, /^\/api\/bots\/alpha\/badge\.png\?v=[\w-]{12}$/);
  // The push itself carries small copies, for a device that can't fetch at display time.
  assert.match(sent[0].iconData, /^data:image\/webp;base64,/);
  assert.match(sent[0].badgeData, /^data:image\/png;base64,/);
  assert.ok(Buffer.byteLength(JSON.stringify(sent[0])) < 3_500, "fits a push service's 4 KB limit");
  assert.equal(typeof sent[0].timestamp, "number");
  assert.equal(sent[1].tag, "waiting:alpha:thread-1");
  // The notice opens the conversation on the card that asks.
  assert.equal(sent[1].url, "/?bot=alpha&thread=thread-1&request=request-1");
  assert.equal(sent[1].kind, "waiting");
  // Answered (here or on another device): every device closes that conversation's notice.
  handler!({ kind: "thread.updated", thread: { id: "thread-1", projectId: "project", status: "running", activityRunStatus: "running", pendingRuntimeRequest: null } });
  await until(() => sent.length === 3);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].kind, "resolved");
  assert.equal(sent[2].tag, sent[1].tag, "the same tag, and so the same push topic, as the waiting notice");
  notifier.stop();
  assert.equal(cancelled, true);
});

test("a resolved push skips Safari, and asks Firefox to leave a quiet notice", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const delivered: Array<{ endpoint: string; urgency?: string; topic?: string; show?: boolean }> = [];
  const store = createPushStore({ file, generateKeys: () => keys, sender: async (target, payload, options) => { delivered.push({ endpoint: target.endpoint, urgency: options?.urgency, topic: options?.topic, show: JSON.parse(payload).show }); } });
  const apple = { ...subscription, endpoint: "https://web.push.apple.com/device" };
  const mozilla = { ...subscription, endpoint: "https://updates.push.services.mozilla.com/wpush/v2/device" };
  for (const item of [subscription, apple, mozilla]) assert.equal((await store.subscribe(item)).ok, true);
  const tag = "waiting:alpha:thread-1";
  assert.equal((await store.send({ title: "Alpha", body: "Waiting for you", tag, url: "/", bot: "alpha", kind: "waiting" })).sent, 3);
  delivered.length = 0;
  assert.equal((await store.send({ title: "Alpha", body: "Answered", tag, url: "/", bot: "alpha", kind: "resolved" })).sent, 2);
  assert.deepEqual(delivered, [
    { endpoint: subscription.endpoint, urgency: "normal", topic: pushTopic(tag), show: undefined },
    { endpoint: mozilla.endpoint, urgency: "normal", topic: pushTopic(tag), show: true },
  ]);
  assert.equal(await store.devices(), 3, "skipped devices keep their subscription");
});

test("disabled Bots and a first thread update do not notify", async () => {
  let handler: any = null;
  const notifier = createPushNotifier({
    connect: async () => ({ stream: (_tag: string, _payload: unknown, onItem: (event: any) => void) => { handler = onItem; return { done: new Promise<void>(() => {}), cancel() {} }; } }) as any,
    bots: async () => [{ slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: false, hidden: false } as any],
    send: async () => { throw new Error("should not send"); },
    retryMs: 60_000,
    log: () => {},
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  handler!({ kind: "thread.updated", thread: { id: "thread-1", projectId: "project", status: "completed", activityRunStatus: "completed" } });
  handler!({ kind: "snapshot", snapshot: { threads: [] } });
  handler!({ kind: "thread.updated", thread: { id: "thread-1", projectId: "project", status: "completed", activityRunStatus: "completed" } });
  await new Promise((resolve) => setImmediate(resolve));
  notifier.stop();
});

const payload = (bot: string) => ({ title: bot, body: "Finished", tag: bot, url: `/?bot=${bot}`, bot });
const second = { endpoint: "https://push.example/sub/2", keys: subscription.keys };

test("a device that has the Bot open is not sent that Bot's push, until it looks away or goes quiet", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const sent: string[] = [];
  let clock = Date.parse("2026-11-10T10:00:00.000Z");
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    now: () => new Date(clock),
    sender: async (target) => { sent.push(target.endpoint); },
  });
  await store.subscribe(subscription);
  await store.subscribe(second);

  assert.deepEqual(await store.presence(subscription.endpoint, "alpha"), { ok: true, watching: true });
  assert.deepEqual(await store.send(payload("alpha")), { sent: 1, removed: 0, watching: 1 });
  assert.deepEqual(sent.splice(0), [second.endpoint]);
  // Another Bot's push still reaches the device that is watching alpha.
  assert.equal((await store.send(payload("beta"))).sent, 2);
  sent.length = 0;

  // The page went away without saying so: the claim lapses on its own.
  clock += 31_000;
  assert.equal((await store.send(payload("alpha"))).sent, 2);
  sent.length = 0;

  await store.presence(subscription.endpoint, "alpha");
  await store.presence(subscription.endpoint, null);
  assert.equal((await store.send(payload("alpha"))).sent, 2);

  // Only a subscribed device can claim to be watching.
  assert.deepEqual(await store.presence("https://push.example/unknown", "alpha"), { ok: true, watching: false });
});

test("a room push is held back on the device that has that room open", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const sent: string[] = [];
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async (target) => { sent.push(target.endpoint); },
  });
  await store.subscribe(subscription);
  await store.subscribe(second);
  const roomPush = (room: string) => ({
    title: "#Design review",
    body: "Max answered",
    tag: `/?room=${room}`,
    url: `/?room=${room}`,
    room,
  });

  assert.deepEqual(await store.presence(subscription.endpoint, null, "room-1"), { ok: true, watching: true });
  assert.deepEqual(await store.send(roomPush("room-1")), { sent: 1, removed: 0, watching: 1 });
  assert.deepEqual(sent.splice(0), [second.endpoint]);
  // Another room, and a Bot, still reach the device that is looking at room-1.
  assert.equal((await store.send(roomPush("room-2"))).sent, 2);
  sent.length = 0;
  assert.equal((await store.send(payload("alpha"))).sent, 2);
  sent.length = 0;

  // Saying it is looking at a Bot, or at nothing, moves the claim off the room.
  await store.presence(subscription.endpoint, "alpha", null);
  assert.equal((await store.send(roomPush("room-1"))).sent, 2);
  await store.presence(subscription.endpoint, null, null);
  assert.equal((await store.send(roomPush("room-1"))).sent, 2);
  sent.length = 0;

  // Switching from a Bot to a room moves the claim the other way: the Bot's push gets through.
  await store.presence(subscription.endpoint, "alpha", null);
  await store.presence(subscription.endpoint, null, "room-1");
  assert.equal((await store.send(payload("alpha"))).sent, 2);
  assert.deepEqual(await store.send(roomPush("room-1")), { sent: 1, removed: 0, watching: 1 });
});

test("a malformed presence report is refused and leaves the claim alone", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const store = createPushStore({ file, generateKeys: () => keys, sender: async () => {} });
  await store.subscribe(subscription);
  // An older page sends only the Bot, and the page's archived references are Bot references too.
  assert.deepEqual(await store.presence(subscription.endpoint, "archived:2f3c-9a"), { ok: true, watching: true });
  assert.deepEqual(await store.presence(subscription.endpoint, "alpha"), { ok: true, watching: true });
  for (const [bot, room] of [[42, null], [{}, null], ["a".repeat(201), null], ["../alpha", null], [null, 7], [null, "room/1"], ["alpha", "x".repeat(65)]]) {
    assert.equal((await store.presence(subscription.endpoint, bot, room)).ok, false, JSON.stringify([bot, room]));
  }
  assert.equal((await store.send(payload("alpha"))).watching, 1);
});

test("pushes are signed with a contact Apple accepts", async () => {
  assert.equal(usableSubject("mailto:threebot@localhost"), null);
  assert.equal(usableSubject("http://bot.example.com"), null);
  assert.equal(usableSubject("https://localhost:8443"), null);
  assert.equal(usableSubject("https://nas.local"), null);
  assert.equal(usableSubject("https://192.168.1.20"), null);
  assert.equal(usableSubject("mailto: <me@example.com>"), null);
  assert.equal(usableSubject("mailto:me@example.com"), "mailto:me@example.com");
  assert.equal(usableSubject("https://bot.example.com/some/path"), "https://bot.example.com");

  const subjects: (string | undefined)[] = [];
  const make = async (options: { subject?: string; appUrl?: string }) => createPushStore({
    file: path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json"),
    generateKeys: () => keys,
    sender: async (_target, _payload, sendOptions) => { subjects.push(sendOptions?.vapidDetails?.subject); },
    subject: undefined,
    appUrl: undefined,
    ...options,
  });

  // Nothing configured: the address the browser subscribed from, kept across restarts.
  const learned = await make({});
  await learned.subscribe(subscription, "http://localhost:5173");
  await learned.send(payload("alpha"));
  await learned.subscribe(subscription, "https://bot.example.com");
  await learned.send(payload("alpha"));
  assert.deepEqual(subjects.splice(0), ["mailto:threebot@localhost", "https://bot.example.com"]);

  const withAppUrl = await make({ appUrl: "https://app.example.com/" });
  await withAppUrl.subscribe(subscription, "https://bot.example.com");
  await withAppUrl.send(payload("alpha"));
  const configured = await make({ subject: "mailto:owner@example.com", appUrl: "https://app.example.com" });
  await configured.subscribe(subscription, "https://bot.example.com");
  await configured.send(payload("alpha"));
  assert.deepEqual(subjects.splice(0), ["https://app.example.com", "mailto:owner@example.com"]);
});

/** A notifier fed by hand, with one Bot whose main conversation is thread "main". */
async function notifierWith(preview?: (threadId: string, stamp: string | null) => Promise<PushPreview | null>) {
  let handler: (event: any) => void = () => {};
  const sent: any[] = [];
  const notifier = createPushNotifier({
    connect: async () => ({ stream: (_tag: string, _payload: unknown, onItem: (event: any) => void) => { handler = onItem; return { done: new Promise<void>(() => {}), cancel() {} }; } }) as any,
    bots: async () => [{ slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "main", notifications: true, hidden: false } as any],
    send: async (item) => { sent.push(item); },
    preview,
    retryMs: 60_000,
    log: () => {},
    now: () => new Date("2026-11-10T10:00:00.000Z"),
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const thread = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, projectId: "project", status, activityRunStatus: status, pendingRuntimeRequest: null, lineage: { rootThreadId: id, parentThreadId: null }, ...extra });
  /** Run a thread from running to `status` and report what was pushed. */
  const finish = async (id: string, status: string, extra: Record<string, unknown> = {}) => {
    sent.length = 0;
    handler({ kind: "thread.updated", thread: thread(id, "running", { ...extra, pendingRuntimeRequest: null }) });
    handler({ kind: "thread.updated", thread: thread(id, "running", { ...extra, pendingRuntimeRequest: null }) });
    handler({ kind: "thread.updated", thread: thread(id, status, extra) });
    await settle();
    return sent.map((item) => item.body);
  };
  return { notifier, finish };
}

test("only the main conversation and a waiting side chat push, as on the page", async () => {
  // This notifier has no routine records (`routines` omitted): the Bot-only path, unchanged. The
  // per-routine defaults and opt-ins are covered by the routineNotifier tests below.
  const { notifier, finish } = await notifierWith();
  const child = (extra: Record<string, unknown> = {}) => ({ lineage: { rootThreadId: "main", parentThreadId: "main", ...extra } });

  assert.deepEqual(await finish("main", "completed"), ["Finished"]);
  // A routine's own thread, and a subagent of the main conversation, are in the Bot's project too.
  assert.deepEqual(await finish("routine-thread", "completed"), []);
  assert.deepEqual(await finish("subagent", "completed", child({ relationshipToParent: "subagent" })), []);
  assert.deepEqual(await finish("subagent", "waiting", { ...child({ relationshipToParent: "subagent" }), pendingRuntimeRequest: { id: "r" } }), []);
  // A side chat only speaks up when it needs the user.
  assert.deepEqual(await finish("side", "completed", child({ sideChat: true })), []);
  assert.deepEqual(await finish("side", "waiting", { ...child({ sideChat: true }), pendingRuntimeRequest: { id: "r" } }), ["A side chat is waiting for you"]);
  // Snoozed until later: quiet. A snooze that has passed: back to normal.
  assert.deepEqual(await finish("main", "completed", { snoozedUntil: "2026-11-10T12:00:00.000Z" }), []);
  assert.deepEqual(await finish("main", "completed", { snoozedUntil: "2026-11-10T09:00:00.000Z" }), ["Finished"]);
  notifier.stop();
});

test("a completion push quotes only this run's own reply", async () => {
  let next: PushPreview | null = null;
  const { notifier, finish } = await notifierWith(async () => next);
  const run = { latestRunStartedAt: "2026-11-10T09:59:00.000Z" };

  next = { role: "assistant", text: "  The review is ready.  ", at: "2026-11-10T09:59:30.000Z" };
  assert.deepEqual(await finish("main", "completed", run), ["The review is ready."]);
  // The newest item is the user's own prompt: the run wrote nothing to quote.
  next = { role: "user", text: "Review the PR please", at: "2026-11-10T09:59:30.000Z" };
  assert.deepEqual(await finish("main", "completed", run), ["Finished"]);
  // A reply from before this run started.
  next = { role: "assistant", text: "Yesterday's answer", at: "2026-11-09T18:00:00.000Z" };
  assert.deepEqual(await finish("main", "completed", run), ["Finished"]);
  next = null;
  assert.deepEqual(await finish("main", "completed", run), ["Finished"]);
  notifier.stop();
});

test("an endpoint unsubscribed while a send is in flight stays removed", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const other = { ...subscription, endpoint: "https://push.example/sub/2" };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async (target) => {
      if (target.endpoint === subscription.endpoint) { await gate; return; }
      throw new WebPushError("gone", 410, {}, "", target.endpoint);
    },
  });
  assert.equal((await store.subscribe(subscription)).ok, true);
  assert.equal((await store.subscribe(other)).ok, true);
  const sending = store.send({ title: "Bot", body: "Waiting", tag: "bot", url: "/", bot: "bot" });
  await new Promise((resolve) => setImmediate(resolve));
  await store.unsubscribe(subscription.endpoint);
  release();
  assert.equal((await sending).removed, 1);
  assert.equal(await store.devices(), 0, "neither the gone endpoint nor the unsubscribed one comes back");
  const reloaded = createPushStore({ file, generateKeys: () => keys, sender: async () => {} });
  assert.equal(await reloaded.devices(), 0, "and that is what was saved");
});

test("a muted Bot's request still resolves, and a reconnect resolves what was answered in the gap", async () => {
  let handler: any = null;
  const client = { stream(_tag: string, _payload: unknown, onItem: (event: any) => void) { handler = onItem; return { done: new Promise<void>(() => {}), cancel() {} }; } };
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: true, hidden: false };
  const sent: any[] = [];
  const notifier = createPushNotifier({ connect: async () => client as any, bots: async () => [bot as any], send: async (payload) => { sent.push(payload); }, retryMs: 60_000, log: () => {} });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  const side = (id: string, pending: boolean) => ({ id, projectId: "project", status: pending ? "waiting" : "running", pendingRuntimeRequest: pending ? { id: `r-${id}` } : null, lineage: { parentThreadId: "thread-1", sideChat: true } });
  handler!({ kind: "snapshot", snapshot: { threads: [side("side-1", false), side("side-2", false)] } });
  handler!({ kind: "thread.updated", thread: side("side-1", true) });
  handler!({ kind: "thread.updated", thread: side("side-2", true) });
  await until(() => sent.length === 2);
  assert.deepEqual(sent.map((p) => [p.kind, p.tag]), [["waiting", "waiting:alpha:side-1"], ["waiting", "waiting:alpha:side-2"]]);
  // A side chat's notice opens that side chat, on the card that asks, not the Bot's main chat.
  assert.deepEqual(sent.map((p) => [p.url, p.thread]), [["/?bot=alpha&thread=side-1&request=r-side-1", "side-1"], ["/?bot=alpha&thread=side-2&request=r-side-2", "side-2"]]);
  bot.notifications = false;
  handler!({ kind: "thread.updated", thread: side("side-1", false) });
  await until(() => sent.length === 3);
  assert.deepEqual(sent.at(-1).kind === "resolved" && sent.at(-1).tag, "waiting:alpha:side-1", "muting the Bot later does not strand its notice");
  // The stream drops; side chat 2 is answered meanwhile; the new snapshot says so.
  handler!({ kind: "snapshot", snapshot: { threads: [side("side-2", false)] } });
  await until(() => sent.length === 4);
  assert.deepEqual([sent.at(-1).kind, sent.at(-1).tag], ["resolved", "waiting:alpha:side-2"]);
  assert.equal(sent.length, 4);
  notifier.stop();
});

test("a device that registers again during a send still gets it, and a late 410 removes only the old record", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const other = { ...subscription, endpoint: "https://push.example/sub/2" };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const delivered: string[] = [];
  let first = true;
  const store = createPushStore({
    file,
    generateKeys: () => keys,
    sender: async (target) => {
      if (target.endpoint === other.endpoint && first) { first = false; await gate; throw new WebPushError("gone", 410, {}, "", target.endpoint); }
      delivered.push(target.endpoint);
    },
  });
  assert.equal((await store.subscribe(other)).ok, true);
  assert.equal((await store.subscribe(subscription)).ok, true);
  const sending = store.send({ title: "Bot", body: "Waiting", tag: "bot", url: "/", bot: "bot" });
  await new Promise((resolve) => setImmediate(resolve));
  // Both devices register again while the first send is still waiting on the push service.
  assert.equal((await store.subscribe(other)).ok, true);
  assert.equal((await store.subscribe(subscription)).ok, true);
  release();
  await sending;
  assert.ok(delivered.includes(subscription.endpoint), "the re-registered device still receives the push");
  assert.equal(await store.devices(), 2, "the fresh registration of the failed endpoint is kept");
});

test("a removed thread that was waiting resolves its notice", async () => {
  let handler: any = null;
  const client = { stream(_tag: string, _payload: unknown, onItem: (event: any) => void) { handler = onItem; return { done: new Promise<void>(() => {}), cancel() {} }; } };
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: true, hidden: false };
  const sent: any[] = [];
  const notifier = createPushNotifier({ connect: async () => client as any, bots: async () => [bot as any], send: async (payload) => { sent.push(payload); }, retryMs: 60_000, log: () => {} });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  const side = { id: "side-1", projectId: "project", status: "waiting", pendingRuntimeRequest: { id: "r" }, lineage: { parentThreadId: "thread-1", sideChat: true } };
  handler!({ kind: "snapshot", snapshot: { threads: [side] } });
  // A project-only enrichment snapshot is not the roster and must not forget the waiting thread.
  handler!({ kind: "snapshot", resolvedRepositoryIdentityRoots: {}, snapshot: { projects: [], threads: [] } });
  handler!({ kind: "thread.removed", threadId: "side-1" });
  await until(() => sent.length === 1);
  assert.deepEqual(sent.map((p) => [p.kind, p.tag]), [["resolved", "waiting:alpha:side-1"]]);
  notifier.stop();
});

test("a rotated subscription renews in one step, and never after push was turned off, also across a restart", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const store = createPushStore({ file, generateKeys: () => keys, sender: async () => {} });
  const rotated = { ...subscription, endpoint: "https://push.example/sub/rotated" };
  // Renewal first, then off (the page now holds the rotated endpoint and removes that one).
  assert.equal((await store.subscribe(subscription)).ok, true);
  assert.equal((await store.subscribe(rotated, undefined, subscription.endpoint)).ok, true);
  assert.deepEqual([await store.has(subscription.endpoint), await store.has(rotated.endpoint)], [false, true], "swapped in one step");
  await store.unsubscribe(rotated.endpoint);
  // Off first, then a late renewal of the endpoint that was turned off.
  assert.equal((await store.subscribe(subscription)).ok, true);
  await store.unsubscribe(subscription.endpoint);
  const late = await store.subscribe(rotated, undefined, subscription.endpoint);
  assert.equal(late.ok, false);
  assert.equal("off" in late && late.off, true);
  const restarted = createPushStore({ file, generateKeys: () => keys, sender: async () => {} });
  assert.equal(await restarted.devices(), 0, "still off after a restart");
});

/** A notifier with T3's task subscription, a Bot, and per-routine records from a plain object. */
async function routineNotifier({
  tasks,
  records = {},
  preview,
  bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "main", notifications: true, hidden: false },
}: {
  tasks: any[];
  records?: Record<string, any>;
  preview?: (threadId: string, stamp: string | null) => Promise<PushPreview | null>;
  bot?: any;
}) {
  let shell: (event: any) => void = () => {};
  let taskEvent: (event: any) => void = () => {};
  const sent: any[] = [];
  const notifier = createPushNotifier({
    connect: async () => ({
      stream(tag: string, _payload: unknown, onItem: (event: any) => void) {
        if (tag === "scheduledTasks.subscribe") { taskEvent = onItem; queueMicrotask(() => onItem({ tasks })); }
        else shell = onItem;
        return { done: new Promise<void>(() => {}), cancel() {} };
      },
    }) as any,
    bots: async () => [bot],
    send: async (item) => { sent.push(item); },
    preview,
    routines: { alerts: async (taskId) => records[taskId] ?? null },
    retryMs: 60_000,
    log: () => {},
    now: () => new Date("2026-11-10T10:00:00.000Z"),
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const thread = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, projectId: "project", status, activityRunStatus: status, pendingRuntimeRequest: null, updatedAt: `2026-11-10T09:59:${status === "running" ? "00" : "30"}.000Z`, lineage: { rootThreadId: id, parentThreadId: null }, ...extra });
  const last = () => { const item = sent.at(-1); sent.length = 0; return item; };
  const finish = async (id: string, status: string, extra: Record<string, unknown> = {}) => {
    shell({ kind: "thread.updated", thread: thread(id, "running", { ...extra, pendingRuntimeRequest: null }) });
    shell({ kind: "thread.updated", thread: thread(id, "running", { ...extra, pendingRuntimeRequest: null }) });
    shell({ kind: "thread.updated", thread: thread(id, status, extra) });
    await settle();
    return last();
  };
  const wait = async (id: string, extra: Record<string, unknown> = {}) => {
    shell({ kind: "thread.updated", thread: thread(id, "running", { ...extra, pendingRuntimeRequest: null }) });
    shell({ kind: "thread.updated", thread: thread(id, "waiting", { ...extra, pendingRuntimeRequest: { id: `request-${id}` } }) });
    await settle();
    return last();
  };
  const answer = async (id: string, extra: Record<string, unknown> = {}) => {
    shell({ kind: "thread.updated", thread: thread(id, "completed", { ...extra, pendingRuntimeRequest: null }) });
    await settle();
    const items = [...sent]; sent.length = 0; return items;
  };
  const snapshot = async (threads: any[]) => { shell({ kind: "snapshot", snapshot: { threads } }); await settle(); };
  const updateTasks = async (next: any[]) => { taskEvent({ tasks: next }); await settle(); };
  return { notifier, finish, wait, answer, snapshot, updateTasks, sent, thread };
}

const routineTasks = [
  { id: "task-chat", title: "Chat check", projectId: "project", threadId: "main", threadMode: "fresh_session" },
  { id: "task-own", title: "Own check", projectId: "project", threadId: "own", threadMode: "continue" },
  { id: "task-new", title: "New check", projectId: "project", threadId: null, threadMode: "new_thread" },
];

test("routines keep yesterday's defaults: the chat speaks, its own and new threads stay silent", async () => {
  const { notifier, finish, wait } = await routineNotifier({
    tasks: routineTasks,
    preview: async (threadId) => ({ role: "assistant", text: "All good", at: "2026-11-10T09:59:30.000Z", ...(threadId === "main" ? { routine: { taskId: "task-chat", runId: "r" } } : {}) }),
  });
  const chat = await finish("main", "completed");
  assert.equal(chat.title, "Alpha · Chat check");
  assert.equal(chat.tag, "routine:task-chat");
  assert.equal(chat.thread, undefined, "a run in the Bot's chat is held back by the Bot's own presence key");
  assert.equal(chat.url, "/?bot=alpha&thread=main");
  assert.equal(chat.body, "All good");
  // Own and new-thread runs were silent before and stay silent without an explicit choice.
  assert.equal(await finish("own", "completed"), undefined);
  assert.equal(await finish("own", "failed"), undefined);
  assert.equal(await wait("own"), undefined);
  assert.equal(await finish("new", "completed"), undefined);
  // A normal thread in the same project stays quiet too.
  assert.equal(await finish("user-thread", "completed"), undefined);
  notifier.stop();
});

test("an opted-in own-thread routine notifies finished, failed and waiting with its own tag and exact link", async () => {
  const preview = async () => ({ role: "assistant", text: "  The report is ready.  ", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-own", runId: "run-own" } });
  const { notifier, finish, wait, answer } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-own": { alerts: { finished: true, failed: true, waiting: true } } },
    preview,
  });
  const finished = await finish("own", "completed");
  assert.deepEqual([finished.title, finished.body, finished.tag, finished.kind, finished.thread, finished.bot], ["Alpha · Own check", "The report is ready.", "routine:task-own", "finished", "own", "alpha"]);
  assert.equal(finished.url, "/?bot=alpha&thread=own");
  const failed = await finish("own", "failed");
  assert.deepEqual([failed.title, failed.body, failed.kind, failed.tag], ["Alpha · Own check", "The run failed", "failed", "routine:task-own"]);
  const waiting = await wait("own");
  assert.deepEqual([waiting.title, waiting.body, waiting.kind, waiting.tag], ["Alpha · Own check", "Needs attention", "waiting", "waiting:alpha:own"]);
  assert.match(waiting.url, /^\/\?bot=alpha&thread=own&request=[\w:.-]+$/, "a routine's wait opens on its request card");
  const resolved = await answer("own");
  assert.deepEqual(resolved.map((item) => [item.kind, item.tag]), [["resolved", "waiting:alpha:own"], ["finished", "routine:task-own"]]);
  notifier.stop();
});

test("a routine that ends in (pass) sends no notice, while a status line still reports", async () => {
  let replies: Record<string, string> = { main: "Nothing new in the inbox. (pass)", own: "(PASS)" };
  const { notifier, finish, wait } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-own": { alerts: { finished: true, waiting: true } } },
    preview: async (threadId) => ({
      role: "assistant",
      text: replies[threadId] ?? "",
      at: "2026-11-10T09:59:30.000Z",
      // As thread-meta marks it from the full reply.
      ...(isSilentRoutinePass(replies[threadId] ?? "") ? { pass: true as const } : {}),
      routine: threadId === "main" ? { taskId: "task-chat", runId: "run-chat" } : { taskId: "task-own", runId: "run-own" },
    }),
  });
  assert.equal(await finish("main", "completed"), undefined, "a chat routine's quiet pass is not a notice");
  assert.equal(await finish("own", "completed"), undefined, "an opted-in own-thread quiet pass is not a notice either");
  // A wait is still a request for the user, whatever the last reply said.
  const waiting = await wait("own");
  assert.equal(waiting.kind, "waiting");
  // A status line that merely contains the word is a real report and still speaks.
  replies = { main: "Nightly checks:\n- lint (pass)", own: "" };
  const report = await finish("main", "completed");
  assert.equal(report.body, "Nightly checks:\n- lint (pass)");
  assert.equal(report.kind, "finished");
  notifier.stop();
});

test("a new-thread routine needs T3's scheduledTaskId evidence and never fires for a subagent or workflow step", async () => {
  let next: PushPreview | null = { role: "assistant", text: "Fresh report", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-new", runId: "run-7" } };
  const { notifier, finish } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-new": { alerts: { finished: true } } },
    preview: async () => next,
  });
  const fresh = await finish("fresh", "completed");
  assert.deepEqual([fresh.title, fresh.body, fresh.tag, fresh.thread], ["Alpha · New check", "Fresh report", "routine:task-new", "fresh"]);
  // No evidence: a normal thread is not attributed to the routine even when its alert is on.
  next = { role: "assistant", text: "Manual reply", at: "2026-11-10T09:59:30.000Z" };
  assert.equal(await finish("normal", "completed"), undefined);
  // A subagent carries no routine message; the preview's old evidence must not label it either.
  next = { role: "assistant", text: "Subagent reply", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-new", runId: "run-8" } };
  assert.equal(await finish("child", "completed", { lineage: { rootThreadId: "own", parentThreadId: "own", relationshipToParent: "subagent" } }), undefined);
  // A T3 workflow step names no parent, but it lives inside its run, never as the routine's result.
  assert.equal(await finish("step", "completed", { lineage: { rootThreadId: "step", parentThreadId: null, relationshipToParent: null, workflowStep: true } }), undefined);
  notifier.stop();
});

test("a main-chat routine can be muted, and a failure can be opted into without touching other runs", async () => {
  const { notifier, finish } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-chat": { alerts: { finished: false, failed: true } } },
    preview: async () => ({ role: "assistant", text: "All good", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-chat", runId: "r" } }),
  });
  assert.equal(await finish("main", "completed"), undefined, "finished is off for this routine");
  const failed = await finish("main", "failed");
  assert.deepEqual([failed.title, failed.body, failed.kind], ["Alpha · Chat check", "The run failed", "failed"]);
  // A manual run in the same chat is not that routine: the Bot's own completion still speaks.
  const manual = await routineNotifier({ tasks: routineTasks, preview: async () => ({ role: "assistant", text: "Manual", at: "2026-11-10T09:59:30.000Z" }) });
  const other = await manual.finish("main", "completed");
  assert.deepEqual([other.title, other.body, other.tag], ["Alpha", "Manual", "alpha"]);
  manual.notifier.stop();
  notifier.stop();
});

test("a muted Bot never gets a routine push, but its waiting notice still closes", async () => {
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "main", notifications: false, hidden: false };
  const { notifier, wait, answer } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-own": { alerts: { waiting: true } } },
    bot,
    preview: async () => ({ role: "assistant", text: "Waiting reply", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-own", runId: "run-own" } }),
  });
  assert.equal(await wait("own"), undefined);
  // The wait began while the Bot was muted; answering still closes anything a previous notice left.
  const resolved = await answer("own");
  assert.deepEqual(resolved.map((item) => [item.kind, item.tag]), [["resolved", "waiting:alpha:own"]]);
  notifier.stop();
});

test("presence can name one conversation, so another thread's notice still arrives", async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "threebot-push-")), "push.json");
  const delivered: string[] = [];
  const store = createPushStore({ file, generateKeys: () => keys, sender: async (target) => { delivered.push(target.endpoint); } });
  assert.equal((await store.subscribe(subscription)).ok, true);
  assert.equal((await store.presence(subscription.endpoint, "alpha", null, "own")).ok, true);
  // Reading the routine's own thread suppresses its notice there...
  assert.equal((await store.send({ title: "Alpha · Own", body: "Finished", tag: "routine:t", url: "/?bot=alpha&thread=own", bot: "alpha", thread: "own" })).watching, 1);
  // ...but the Bot's chat finishing elsewhere is still delivered.
  assert.equal((await store.send({ title: "Alpha", body: "Finished", tag: "alpha", url: "/?bot=alpha", bot: "alpha" })).sent, 1);
  assert.deepEqual(delivered, [subscription.endpoint]);
  // A malformed conversation id is a refusal, not a silent "looked away".
  assert.equal((await store.presence(subscription.endpoint, "alpha", null, "bad thread")).ok, false);
});


test("a manual turn in a routine's own thread is never a routine result", async () => {
  const { notifier, finish, wait } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-own": { alerts: { finished: true, failed: true, waiting: true } } },
    // The newest run is the user's own turn: T3's projection has no scheduledTaskId on it.
    preview: async () => ({ role: "assistant", text: "Manual reply", at: "2026-11-10T09:59:30.000Z" }),
  });
  assert.equal(await finish("own", "completed"), undefined);
  assert.equal(await finish("own", "failed"), undefined);
  assert.equal(await wait("own"), undefined);
  notifier.stop();
});

test("a new-thread wait recovered from a snapshot closes when answered, without replaying it", async () => {
  const { notifier, snapshot, answer, thread } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-new": { alerts: { waiting: true } } },
    preview: async () => ({ role: "assistant", text: "Waiting reply", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-new", runId: "run-new" } }),
  });
  await snapshot([thread("run-new", "waiting", { pendingRuntimeRequest: { id: "approval" } })]);
  const resolved = await answer("run-new");
  assert.deepEqual(resolved.map((item) => [item.kind, item.tag]), [["resolved", "waiting:alpha:run-new"]]);
  notifier.stop();
});

test("the task stream reconnects and forgets its routines when it ends", async () => {
  let shell: (event: any) => void = () => {};
  let endTask: (() => void) | null = null;
  let taskSubscriptions = 0, shellSubscriptions = 0, connects = 0;
  const task = { id: "task-own", title: "Own check", projectId: "project", threadId: "own", threadMode: "continue" };
  const client = {
    stream(tag: string, _payload: unknown, onItem: (event: any) => void) {
      if (tag === "scheduledTasks.subscribe") {
        taskSubscriptions += 1;
        queueMicrotask(() => onItem({ tasks: [task] }));
        return { done: new Promise<void>((resolve) => { endTask = resolve; }), cancel() {} };
      }
      shellSubscriptions += 1; shell = onItem;
      return { done: new Promise<void>(() => {}), cancel() {} };
    },
  };
  const sent: any[] = [];
  const notifier = createPushNotifier({
    connect: async () => { connects += 1; return client as any; },
    bots: async () => [{ slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "main", notifications: true, hidden: false } as any],
    send: async (payload) => { sent.push(payload); },
    preview: async () => ({ role: "assistant", text: "Report", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-own", runId: "run" } }),
    routines: { alerts: async () => ({ alerts: { finished: true } }) },
    retryMs: 10,
    log: () => {},
  });
  void notifier.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([taskSubscriptions, shellSubscriptions], [1, 1]);
  endTask!();
  await new Promise((resolve) => setTimeout(resolve, 5));
  // Before the next task snapshot, an old map must not attribute a manual completion.
  const event = (status: string) => ({ kind: "thread.updated", thread: { id: "own", projectId: "project", status, activityRunStatus: status, pendingRuntimeRequest: null, updatedAt: "2026-11-10T09:59:30.000Z", lineage: { rootThreadId: "own", parentThreadId: null } } });
  shell(event("running"));
  shell(event("completed"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [], "the ended task stream must not leave a stale attribution map");
  for (let i = 0; i < 200 && (taskSubscriptions < 2 || shellSubscriptions < 2); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(connects >= 2 && taskSubscriptions >= 2 && shellSubscriptions >= 2, `expected a reconnect, got ${connects}/${taskSubscriptions}/${shellSubscriptions}`);
  notifier.stop();
});


test("an opted-in dispatch failure comes from the task snapshot, without inventing a conversation", async () => {
  const base = { ...routineTasks.find((task) => task.id === "task-new")!, lastRunAt: "2026-11-10T09:00:00.000Z", lastRunStatus: "succeeded" };
  const { notifier, updateTasks, sent } = await routineNotifier({
    tasks: [base],
    records: { "task-new": { alerts: { failed: true } } },
  });
  await updateTasks([{ ...base, lastRunAt: "2026-11-10T10:00:00.000Z", lastRunStatus: "failed" }]);
  assert.equal(sent.length, 1);
  const push = sent[0];
  assert.deepEqual([push.title, push.body, push.tag, push.kind], ["Alpha · New check", "The run could not be dispatched.", "routine:task-new", "failed"]);
  assert.equal(push.thread, undefined, "a dispatch that never started a thread must not link one");
  assert.equal(push.url, "/?bot=alpha");
  // A first snapshot with an already-failed task is history, not a fresh event.
  const seeded = await routineNotifier({ tasks: [{ ...base, lastRunStatus: "failed" }], records: { "task-new": { alerts: { failed: true } } } });
  assert.deepEqual(seeded.sent, []);
  seeded.notifier.stop();
  notifier.stop();
});

test("a dispatch failure stays quiet without the per-routine opt-in or an owner", async () => {
  const base = { ...routineTasks.find((task) => task.id === "task-new")!, lastRunAt: "2026-11-10T09:00:00.000Z", lastRunStatus: "succeeded" };
  const off = await routineNotifier({ tasks: [base], records: {} });
  await off.updateTasks([{ ...base, lastRunAt: "2026-11-10T10:00:00.000Z", lastRunStatus: "failed" }]);
  assert.deepEqual(off.sent, []);
  off.notifier.stop();
  const adopted = { slug: "alpha", name: "Alpha", projectId: "user-repo", mainThreadId: "main", notifications: true, hidden: false, adopted: true };
  const noOwner = await routineNotifier({ tasks: [{ ...base, projectId: "user-repo" }], records: { "task-new": { alerts: { failed: true } } }, bot: adopted });
  await noOwner.updateTasks([{ ...base, projectId: "user-repo", lastRunAt: "2026-11-10T10:00:00.000Z", lastRunStatus: "failed" }]);
  assert.deepEqual(noOwner.sent, [], "an adopted project with one Bot is not ownership");
  noOwner.notifier.stop();
});

test("a run that ends on a T3 move or feedback card pushes as waiting, on that card", async () => {
  let next: PushPreview | null = null;
  const { notifier, finish } = await notifierWith(async () => next);
  const run = { latestRunStartedAt: "2026-11-10T09:59:00.000Z" };
  next = { role: "assistant", text: "Shall I move?", at: "2026-11-10T09:59:30.000Z", pendingCard: { id: "handoff-1", type: "handoff_request" } };
  assert.deepEqual(await finish("main", "completed", run), ["Waiting for you"]);
  // A failed run says it failed, whatever card it left.
  next = { role: "assistant", text: "Shall I move?", at: "2026-11-10T09:59:30.000Z", pendingCard: { id: "handoff-1", type: "handoff_request" } };
  assert.notDeepEqual(await finish("main", "failed", run), ["Waiting for you"]);
  next = { role: "assistant", text: "Done.", at: "2026-11-10T09:59:30.000Z" };
  assert.deepEqual(await finish("main", "completed", run), ["Done."]);
  // A side chat that ends on a card speaks; one that just finishes stays quiet.
  const side = { ...run, lineage: { rootThreadId: "main", parentThreadId: "main", sideChat: true } };
  next = { role: "assistant", text: "Report?", at: "2026-11-10T09:59:30.000Z", pendingCard: { id: "feedback-1", type: "feedback_request" } };
  assert.deepEqual(await finish("side", "completed", side), ["A side chat is waiting for you"]);
  next = { role: "assistant", text: "Done.", at: "2026-11-10T09:59:30.000Z" };
  assert.deepEqual(await finish("side", "completed", side), []);
  notifier.stop();
});

test("a routine with only its waiting alert on still hears about a run that ended on a card", async () => {
  const { notifier, finish } = await routineNotifier({
    tasks: routineTasks,
    records: { "task-own": { alerts: { waiting: true } } },
    preview: async () => ({ role: "assistant", text: "Shall I move?", at: "2026-11-10T09:59:30.000Z", routine: { taskId: "task-own", runId: "run-own" }, pendingCard: { id: "handoff-1", type: "handoff_request" } }),
  });
  const waiting = await finish("own", "completed");
  assert.deepEqual([waiting?.title, waiting?.kind, waiting?.tag], ["Alpha · Own check", "waiting", "waiting:alpha:own"]);
  notifier.stop();
});

test("long routine runs past the projection message window preserve routine attribution, (pass) suppression, and failure alerts", async () => {
  const colonTask = "scheduled-task:command:mcp:550e8400-e29b-41d4-a716-446655440000:schedule-task:nightly";
  const tasks = [
    { id: colonTask, title: "Nightly sweep", projectId: "project", threadId: "main", threadMode: "fresh_session" },
  ];
  let projection: Parameters<typeof latestPreview>[0] = null;
  const { notifier, finish } = await routineNotifier({
    tasks,
    records: { [colonTask]: { alerts: { finished: true, failed: true } } },
    preview: async () => latestPreview(projection),
  });

  // 1. Long run (>75 items) whose triggering message dropped out of projection.messages still tags the routine push.
  projection = {
    turnItems: [{ ordinal: 120, type: "assistant_message", text: "Found 2 items.", completedAt: "2026-11-10T09:59:30.000Z" }],
    messages: [],
    runs: [{ id: "run-1", userMessageId: `scheduled-task-message:${colonTask}:1733800000000:scheduled`, requestedAt: "2026-11-10T09:59:00.000Z" }],
  };
  const finished = await finish("main", "completed");
  assert.deepEqual([finished?.title, finished?.body, finished?.tag], ["Alpha · Nightly sweep", "Found 2 items.", `routine:${colonTask}`]);

  // 2. Long run ending in (pass) stays suppressed instead of falling back to the Bot's plain push.
  projection = {
    turnItems: [{ ordinal: 125, type: "assistant_message", text: "All quiet.\n(pass)", completedAt: "2026-11-10T09:59:30.000Z" }],
    messages: [],
    runs: [{ id: "run-2", userMessageId: `scheduled-task-message:${colonTask}:1733800000000:manual`, requestedAt: "2026-11-10T09:59:00.000Z" }],
  };
  assert.equal(await finish("main", "completed"), undefined, "a long (pass) run must not fall back to the Bot's plain push");

  // 3. Long failed run still fires the routine's failed alert.
  projection = {
    turnItems: [{ ordinal: 130, type: "assistant_message", text: "Working...", completedAt: "2026-11-10T09:59:20.000Z" }],
    messages: [],
    runs: [{ id: "run-3", userMessageId: `scheduled-task-message:${colonTask}:webhook:delivery:relay:abc-123`, requestedAt: "2026-11-10T09:59:00.000Z" }],
  };
  const failed = await finish("main", "failed");
  assert.deepEqual([failed?.title, failed?.body, failed?.kind, failed?.tag], ["Alpha · Nightly sweep", "The run failed", "failed", `routine:${colonTask}`]);

  notifier.stop();
});

test("a T3 restart: the shell stream resubscribes once at a time, backs off, logs one line each way, and resolves what was answered in the gap", async () => {
  const logs: string[] = [];
  let failing = 0;
  let subscriptions = 0, live = 0, mostLive = 0;
  let handler: ((event: any) => void) | null = null;
  let end: ((error?: Error) => void) | null = null;
  const refused = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3773"), { code: "ECONNREFUSED" }) });
  const streams = {
    subscribeShell(onItem: (event: any) => void) {
      subscriptions += 1;
      if (failing > 0) { failing -= 1; return { done: Promise.reject(refused()), cancel() {} }; }
      live += 1; mostLive = Math.max(mostLive, live);
      let cancelled = false;
      handler = onItem;
      const done = new Promise<void>((resolve, reject) => { end = (error) => (error ? reject(error) : resolve()); });
      return { done, cancel() { if (!cancelled) { cancelled = true; live -= 1; } } };
    },
    subscribeTasks() { throw new Error("no routines in this test"); },
  };
  const bot = { slug: "alpha", name: "Alpha", projectId: "project", mainThreadId: "thread-1", notifications: true, hidden: false };
  const sent: any[] = [];
  const notifier = createPushNotifier({
    connect: async () => { throw new Error("streams are shared"); }, streams: streams as any,
    bots: async () => [bot as any], send: async (payload) => { sent.push(payload); }, retryMs: 5, maxRetryMs: 20, log: (line) => logs.push(line),
  });
  void notifier.start();
  await until(() => handler !== null);
  const main = (pending: boolean) => ({ id: "thread-1", projectId: "project", status: pending ? "waiting" : "running", pendingRuntimeRequest: pending ? { id: "r-1" } : null, lineage: { parentThreadId: null } });
  handler!({ kind: "snapshot", snapshot: { threads: [main(false)] } });
  handler!({ kind: "thread.updated", thread: main(true) });
  await until(() => sent.length === 1);
  assert.equal(sent[0].kind, "waiting");

  // T3 restarts: the stream drops and the next six subscriptions are refused while it starts again.
  failing = 6;
  const before = subscriptions;
  handler = null;
  end!(new Error("socket closed 1006 "));
  await until(() => handler !== null);
  assert.equal(subscriptions - before, 7, "six refused tries, then one that works");
  assert.equal(mostLive, 1, "never two live subscriptions: the old one is cancelled before the next");
  assert.equal(live, 1);
  // The request was answered during the gap: the new snapshot closes its notice.
  handler!({ kind: "snapshot", snapshot: { threads: [main(false)] } });
  await until(() => sent.length === 2);
  assert.deepEqual([sent[1].kind, sent[1].tag], ["resolved", "waiting:alpha:thread-1"]);
  // One line when it went away, one when it came back: not one per retry.
  const t3Lines = logs.filter((line) => line.includes("T3"));
  assert.equal(t3Lines.length, 2, t3Lines.join("\n"));
  assert.match(t3Lines[0]!, /push: T3 shell stream ended: socket closed/);
  assert.match(t3Lines[1]!, /push: T3 streams back after 6 failed reconnects/);
  notifier.stop();
  assert.equal(live, 0);
});
