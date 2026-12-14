// Team mode: storage, access rules, the member socket filter, and session separation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createGatewayAuth } from "./gateway-auth.mts";
import {
  buildView,
  createThreadIndex,
  filterShellValue,
  memberRestRule,
  memberRpcDecision,
  memberT3HttpRule,
  OWNER_ACTOR,
  type Actor,
  type ViewBot,
} from "./team-access.mts";
import { createTeamStore, hashPassword, OWNER_ID, verifyPassword } from "./team-store.mts";
import { createMemberRpcFilter } from "./team-ws.mts";

const tmp = () => mkdtempSync(path.join(tmpdir(), "threebot-team-"));

// ---------- Fixtures: two people, three Bots ----------
// "office" is shared (owner's), "alice-notes" is Alice's private Bot, "bob-crm" is Bob's private Bot.
const ALICE: Actor = { id: "11111111-1111-4111-8111-111111111111", name: "Alice", role: "member", owner: false };
const BOB: Actor = { id: "22222222-2222-4222-8222-222222222222", name: "Bob", role: "member", owner: false };
const BOTS: ViewBot[] = [
  { slug: "office", projectId: "p-office", mainThreadId: "t-office", workspaceRoot: "/data/bots/office" },
  { slug: "alice-notes", projectId: "p-alice", mainThreadId: "t-alice", workspaceRoot: "/data/bots/alice-notes" },
  { slug: "bob-crm", projectId: "p-bob", mainThreadId: "t-bob", workspaceRoot: "/data/bots/bob-crm" },
];
// Alice may chat with the office Bot, manages her notes Bot, and doesn't see Bob's CRM Bot.
const LEVELS = { office: "chat", "alice-notes": "manage", "bob-crm": "none" } as const;
// Carol may only read the office Bot.
const CAROL: Actor = { id: "33333333-3333-4333-8333-333333333333", name: "Carol", role: "member", owner: false };
const CAROL_LEVELS = { office: "view", "alice-notes": "none", "bob-crm": "none" } as const;

function threadsIndex() {
  const index = createThreadIndex();
  index.apply({
    kind: "snapshot",
    snapshot: {
      projects: [{ id: "p-office" }, { id: "p-alice" }, { id: "p-bob" }],
      threads: [
        { id: "t-office", projectId: "p-office" },
        { id: "t-office-2", projectId: "p-office" },
        { id: "t-alice", projectId: "p-alice" },
        { id: "t-bob", projectId: "p-bob" },
        { id: "t-bob-side", projectId: "p-bob", lineage: { rootThreadId: "t-bob", parentThreadId: "t-bob" } },
        { id: "t-stray", projectId: "p-elsewhere" },
      ],
    },
  });
  return index;
}

const viewOf = (actor: Actor, granted?: Map<string, string | null>) =>
  buildView({ actor, bots: BOTS, levels: actor.id === CAROL.id ? { ...CAROL_LEVELS } : { ...LEVELS }, threads: threadsIndex(), granted });

// ---------- Store ----------

test("passwords hash with scrypt and verify only the right one", async () => {
  const stored = await hashPassword("a long enough password");
  assert.match(stored, /^scrypt\$32768\$8\$1\$/);
  assert.equal(await verifyPassword("a long enough password", stored), true);
  assert.equal(await verifyPassword("a long enough passwordX", stored), false);
  assert.equal(await verifyPassword("anything", "plain-text"), false);
});

test("invites work once, then sign in with the chosen username", async () => {
  const dir = tmp();
  try {
    const store = createTeamStore(path.join(dir, "team.db"));
    assert.equal(store.teamActive(), false);
    const { token } = store.createInvite({ role: "member", name: "Alice", createdBy: OWNER_ID });
    const user = await store.acceptInvite({ token, username: "Alice", name: "", password: "correct horse battery" });
    assert.equal(user.username, "alice");
    assert.equal(user.name, "Alice");
    assert.equal(user.role, "member");
    assert.equal(store.teamActive(), true);
    await assert.rejects(store.acceptInvite({ token, username: "eve", name: "Eve", password: "correct horse battery" }), /no longer valid/);
    assert.equal((await store.verifyLogin("ALICE", "correct horse battery"))?.id, user.id);
    assert.equal(await store.verifyLogin("alice", "wrong password!!"), null);
    store.updateUser(user.id, { disabled: true });
    assert.equal(await store.verifyLogin("alice", "correct horse battery"), null);
    assert.equal(store.activeUser(user.id), null);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invites expire, reject weak passwords, reserved and duplicate usernames", async () => {
  const dir = tmp();
  try {
    let now = Date.parse("2026-12-14T10:00:00Z");
    const store = createTeamStore(path.join(dir, "team.db"), { now: () => now });
    const a = store.createInvite({ role: "member", createdBy: OWNER_ID });
    await assert.rejects(store.acceptInvite({ token: a.token, username: "bob", name: "Bob", password: "short" }), /at least 10/);
    await assert.rejects(store.acceptInvite({ token: a.token, username: "owner", name: "x", password: "long enough pw" }), /taken/);
    await store.acceptInvite({ token: a.token, username: "bob", name: "Bob", password: "long enough pw" });
    const b = store.createInvite({ role: "member", createdBy: OWNER_ID });
    await assert.rejects(store.acceptInvite({ token: b.token, username: "bob", name: "Bob 2", password: "long enough pw" }), /taken/);
    const c = store.createInvite({ role: "member", createdBy: OWNER_ID });
    now += 8 * 24 * 3600 * 1000;
    assert.equal(store.openInvite(c.token), null);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("levels: Everyone defaults to manage, roles add, the highest wins, saves are revision-checked", async () => {
  const dir = tmp();
  try {
    const store = createTeamStore(path.join(dir, "team.db"));
    const join = async (username: string) => {
      const { token } = store.createInvite({ role: "member", createdBy: OWNER_ID });
      return store.acceptInvite({ token, username, name: username, password: "long enough pw" });
    };
    const ana = await join("ana");
    const ben = await join("ben");
    const slugs = ["office", "hr", "new-bot"];
    assert.deepEqual(store.levelsFor(ana.id, slugs), { office: "manage", hr: "manage", "new-bot": "manage" }, "a server with no roles works as before");
    const saved = store.saveAccess({
      revision: store.accessSet().revision,
      everyone: { office: "chat", hr: "none" },
      roles: [{ id: "hr-team", name: "HR", agents: { hr: "manage", office: "view" }, memberIds: [ana.id, "not-a-user"] }],
    }, { slugs });
    assert.deepEqual(saved.roles[0].memberIds, [ana.id], "unknown people are dropped");
    assert.deepEqual(store.levelsFor(ana.id, slugs), { office: "chat", hr: "manage", "new-bot": "manage" });
    assert.deepEqual(store.levelsFor(ben.id, slugs), { office: "chat", hr: "none", "new-bot": "manage" });
    assert.throws(() => store.saveAccess({ revision: saved.revision - 1, everyone: {}, roles: [] }, { slugs }), /changed the roles/);
    assert.throws(() => store.saveAccess({ revision: saved.revision, everyone: { hr: "admin" }, roles: [] }, { slugs }), /Invalid level/);
    store.removeUser(ana.id);
    assert.deepEqual(store.accessSet().roles[0].memberIds, [], "leaving removes a person from every role");
    store.forgetBot("hr");
    assert.equal(store.accessSet().everyone.hr, undefined, "a deleted Bot loses its levels");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- Views ----------

test("a member's levels decide what they see and change", () => {
  const alice = viewOf(ALICE);
  assert.equal(alice.canSeeBot("office"), true);
  assert.equal(alice.canSeeBot("alice-notes"), true);
  assert.equal(alice.canSeeBot("bob-crm"), false);
  assert.equal(alice.canManageBot("office"), false);
  assert.equal(alice.canManageBot("alice-notes"), true);
  assert.equal(alice.canSeeBot("unlisted"), false, "a Bot the gateway hasn't listed stays closed");
  assert.equal(alice.canSeeThread("t-office-2"), true);
  assert.equal(alice.canSeeThread("t-alice"), true);
  assert.equal(alice.canSeeThread("t-bob"), false);
  assert.equal(alice.canSeeThread("t-bob-side"), false);
  assert.equal(alice.canSeeThread("t-stray"), false, "threads outside any Bot stay hidden from members");
  assert.equal(alice.canSeeThread("t-unknown"), false);
  assert.equal(alice.canSeeWorkspace("/data/bots/office/notes"), true);
  assert.equal(alice.canSeeWorkspace("/data/bots/bob-crm"), false);
  assert.equal(alice.canSeeWorkspace("/data/bots/office-evil"), false, "prefix of another Bot's folder name");
  const owner = viewOf(OWNER_ACTOR);
  assert.equal(owner.canSeeThread("t-bob"), true);
});

test("a granted new thread counts only until T3 reports where it really is", () => {
  const granted = new Map<string, string | null>();
  const alice = viewOf(ALICE, granted);
  alice.grantThread("t-new", "p-alice");
  assert.equal(alice.canSeeThread("t-new"), true);
  // Naming Bob's existing thread as a "new" one must not reveal it.
  alice.grantThread("t-bob", "p-alice");
  assert.equal(alice.canSeeThread("t-bob"), false);
});

// ---------- REST rules ----------

test("member REST rules are default-deny", () => {
  const rule = (method: string, p: string) => memberRestRule(method, p, new URL(`http://x${p}`));
  assert.equal(rule("GET", "/api/vault").kind, "deny");
  assert.equal(rule("PUT", "/api/settings").kind, "deny");
  assert.equal(rule("GET", "/api/settings").kind, "allow");
  assert.equal(rule("GET", "/api/machines").kind, "deny");
  assert.equal(rule("POST", "/api/access/password").kind, "deny");
  assert.equal(rule("GET", "/api/bots").kind, "list-bots");
  assert.deepEqual(rule("PUT", "/api/bots/bob-crm"), { kind: "bot", slug: "bob-crm", need: "manage" });
  assert.deepEqual(rule("GET", "/api/bots/bob-crm/avatar.png"), { kind: "bot", slug: "bob-crm", need: "view" });
  assert.equal(rule("DELETE", "/api/bots/office").kind, "deny", "deleting a Bot stays admin-only");
  assert.equal(rule("DELETE", "/api/rooms/r1").kind, "deny");
  assert.equal(rule("POST", "/api/rooms/r1/messages").kind, "allow");
  assert.equal(rule("POST", "/api/rooms").kind, "room-members");
  assert.equal(rule("POST", "/api/bots/bob-crm/release").kind, "deny");
  assert.equal(rule("GET", "/api/bots/bob-crm/export").kind, "deny");
  assert.deepEqual(memberRestRule("GET", "/api/memory", new URL("http://x/api/memory?slug=bob-crm")), { kind: "bot", slug: "bob-crm", need: "view" });
});

test("member T3 HTTP: history needs the thread, provider sign-in stays admin-only", () => {
  assert.deepEqual(memberT3HttpRule("GET", "/api/orchestration/threads/t-bob/history"), { thread: "t-bob" });
  assert.deepEqual(memberT3HttpRule("POST", "/api/providers/auth/start"), { allow: false });
  assert.deepEqual(memberT3HttpRule("GET", "/api/mcp-gateway"), { allow: false });
  assert.deepEqual(memberT3HttpRule("GET", "/.well-known/t3/environment"), { allow: true });
});

// ---------- RPC rules ----------

test("member RPC: thread requests need a visible thread; admin operations are refused", () => {
  const alice = viewOf(ALICE);
  assert.equal(memberRpcDecision("orchestration.subscribeThread", { threadId: "t-office" }, alice).allow, true);
  assert.equal(memberRpcDecision("orchestration.subscribeThread", { threadId: "t-bob" }, alice).allow, false);
  assert.equal(memberRpcDecision("orchestration.getThreadProjection", { threadId: "t-bob-side" }, alice).allow, false);
  assert.equal(memberRpcDecision("projects.readFile", { cwd: "/data/bots/bob-crm", relativePath: "x" }, alice).allow, false);
  assert.equal(memberRpcDecision("projects.readFile", { cwd: "/data/bots/office", relativePath: "x" }, alice).allow, true);
  assert.equal(memberRpcDecision("server.updateSettings", { patch: {} }, alice).allow, false);
  assert.equal(memberRpcDecision("server.refreshProviders", {}, alice).allow, false);
  assert.equal(memberRpcDecision("pullRequests.detail", {}, alice).allow, false);
  assert.equal(memberRpcDecision("something.new", {}, alice).allow, false, "unknown tags are refused");
  assert.equal(memberRpcDecision("projects.mutate", { type: "project.delete", projectId: "p-alice" }, alice).allow, false);
  assert.equal(memberRpcDecision("projects.mutate", { type: "project.update", projectId: "p-office", title: "x" }, alice).allow, false, "chat isn't enough to rename");
  assert.equal(memberRpcDecision("projects.mutate", { type: "project.update", projectId: "p-alice", title: "x" }, alice).allow, true);
});

test("member commands: messages are attributed; forks and creates are scoped", () => {
  const alice = viewOf(ALICE);
  const send = memberRpcDecision("orchestration.dispatchCommand", { type: "message.dispatch", threadId: "t-office", text: "hello" }, alice);
  assert.ok(send.allow && (send.rewrite as any).text === "[Alice] hello");
  assert.equal(memberRpcDecision("orchestration.dispatchCommand", { type: "message.dispatch", threadId: "t-bob", text: "hi" }, alice).allow, false);
  assert.equal(memberRpcDecision("orchestration.dispatchCommand", { type: "thread.create", threadId: "n1", projectId: "p-bob" }, alice).allow, false);
  const create = memberRpcDecision("orchestration.dispatchCommand", { type: "thread.create", threadId: "n1", projectId: "p-office" }, alice);
  assert.ok(create.allow && create.grant?.threadId === "n1");
  assert.equal(memberRpcDecision("orchestration.dispatchCommand", { type: "thread.fork", sourceThreadId: "t-bob", targetThreadId: "n2" }, alice).allow, false);
  const fork = memberRpcDecision("orchestration.dispatchCommand", { type: "thread.fork", sourceThreadId: "t-office", targetThreadId: "n2" }, alice);
  assert.ok(fork.allow && fork.grant?.threadId === "n2");
  assert.equal(memberRpcDecision("orchestration.dispatchCommand", { type: "project.create" }, alice).allow, false);
});

test("member routines: changing one needs manage on its Bot, by id seen on this socket", () => {
  const alice = viewOf(ALICE);
  const known = new Map([["task-office", { threadId: null, projectId: "p-office" }], ["task-notes", { threadId: "t-alice", projectId: null }]]);
  const opts = { knownTask: (id: string) => known.get(id) };
  assert.equal(memberRpcDecision("scheduledTasks.runNow", { id: "task-notes" }, alice, opts).allow, true);
  assert.equal(memberRpcDecision("scheduledTasks.runNow", { id: "task-office" }, alice, opts).allow, false, "chat isn't enough for routines");
  assert.equal(memberRpcDecision("scheduledTasks.runNow", { id: "task-bob" }, alice, opts).allow, false);
  assert.equal(memberRpcDecision("scheduledTasks.upsert", { projectId: "p-bob", title: "x" }, alice, opts).allow, false);
  assert.equal(memberRpcDecision("scheduledTasks.upsert", { projectId: "p-alice", title: "x" }, alice, opts).allow, true);
  assert.equal(memberRpcDecision("scheduledTasks.upsert", { id: "task-office", projectId: "p-alice" }, alice, opts).allow, false, "can't take over a routine of a Bot they don't manage");
});

test("view level: read everything, write nothing", () => {
  const carol = viewOf(CAROL);
  assert.equal(memberRpcDecision("orchestration.subscribeThread", { threadId: "t-office" }, carol).allow, true);
  assert.equal(memberRpcDecision("projects.readFile", { cwd: "/data/bots/office", relativePath: "x" }, carol).allow, true);
  const send = memberRpcDecision("orchestration.dispatchCommand", { type: "message.dispatch", threadId: "t-office", text: "hi" }, carol);
  assert.equal(send.allow, false);
  assert.match((send as { reason: string }).reason, /read this Bot but not write/);
  assert.equal(memberRpcDecision("orchestration.forceStopThread", { threadId: "t-office" }, carol).allow, false);
  assert.equal(memberRpcDecision("orchestration.dispatchCommand", { type: "thread.create", threadId: "n", projectId: "p-office" }, carol).allow, false);
  assert.equal(memberRpcDecision("attachments.createUploadUrl", { threadId: "t-office" }, carol).allow, false);
  const hidden = memberRpcDecision("orchestration.subscribeThread", { threadId: "t-bob" }, carol);
  assert.match((hidden as { reason: string }).reason, /isn't shared/, "a hidden Bot isn't named as read-only");
});

test("shell filtering drops other people's Bots and threads", () => {
  const alice = viewOf(ALICE);
  const out = filterShellValue({
    kind: "snapshot",
    snapshot: {
      projects: [{ id: "p-office" }, { id: "p-alice" }, { id: "p-bob" }],
      threads: [{ id: "t-office", projectId: "p-office" }, { id: "t-bob", projectId: "p-bob" }],
    },
  }, alice);
  assert.deepEqual(out.snapshot.projects.map((p: any) => p.id), ["p-office", "p-alice"]);
  assert.deepEqual(out.snapshot.threads.map((t: any) => t.id), ["t-office"]);
});

// ---------- Socket filter ----------

test("the member socket refuses before T3, rewrites messages, and filters streams", () => {
  const filter = createMemberRpcFilter({ viewFor: (granted) => viewOf(ALICE, granted) });
  const refused = filter.fromClient(JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.subscribeThread", payload: { threadId: "t-bob" }, headers: [] }));
  assert.equal(refused.forward, undefined);
  const reply = JSON.parse(refused.reply!);
  assert.equal(reply._tag, "Exit");
  assert.equal(reply.requestId, "1");
  assert.equal(reply.exit._tag, "Failure");

  const sent = filter.fromClient(JSON.stringify({ _tag: "Request", id: "2", tag: "orchestration.dispatchCommand", payload: { type: "message.dispatch", threadId: "t-office", text: "hi" }, headers: [] }));
  assert.equal(JSON.parse(sent.forward!).payload.text, "[Alice] hi");

  const sub = filter.fromClient(JSON.stringify({ _tag: "Request", id: "3", tag: "orchestration.subscribeShell", payload: {}, headers: [] }));
  assert.ok(sub.forward);
  const chunk = filter.fromUpstream(JSON.stringify({
    _tag: "Chunk", requestId: "3",
    values: [
      { kind: "thread.updated", thread: { id: "t-bob", projectId: "p-bob", title: "Bob's secrets" } },
      { kind: "thread.updated", thread: { id: "t-office", projectId: "p-office", title: "Office" } },
    ],
  }));
  const parsed = JSON.parse(chunk!);
  assert.deepEqual(parsed.values.map((v: any) => v.thread.id), ["t-office"]);
  assert.doesNotMatch(chunk!, /secrets/);

  // A chunk whose values are all hidden still arrives (empty) so the browser acknowledges it.
  const empty = JSON.parse(filter.fromUpstream(JSON.stringify({ _tag: "Chunk", requestId: "3", values: [{ kind: "thread.updated", thread: { id: "t-bob", projectId: "p-bob" } }] }))!);
  assert.deepEqual(empty.values, []);

  // Garbage and binary-looking frames are not forwarded.
  assert.deepEqual(filter.fromClient("not json"), {});
});

test("a removed member's open socket stops seeing anything", () => {
  let removed = false;
  const filter = createMemberRpcFilter({
    viewFor: (granted) => removed
      ? buildView({ actor: ALICE, bots: [], levels: {}, threads: threadsIndex(), granted })
      : viewOf(ALICE, granted),
  });
  const ask = (id: string) => filter.fromClient(JSON.stringify({ _tag: "Request", id, tag: "orchestration.subscribeThread", payload: { threadId: "t-office" }, headers: [] }));
  assert.ok(ask("1").forward);
  removed = true;
  assert.equal(ask("2").forward, undefined);
});

// ---------- Sessions ----------

async function authFixture() {
  const dir = tmp();
  const store = createTeamStore(path.join(dir, "team.db"));
  const auth = await createGatewayAuth({
    appDir: dir, dataRoot: dir, localPort: 0, envPassword: "owner-password", appUrl: "", secondaryProfile: false,
    env: {}, team: store,
  });
  const reqWith = (cookie: string) => ({ headers: { cookie: `bot_session=${cookie}`, host: "example.com" }, socket: { remoteAddress: "203.0.113.9", localPort: 1 } }) as any;
  return { dir, store, auth, reqWith };
}

test("member and owner sessions can't be confused or forged", async () => {
  const { dir, store, auth, reqWith } = await authFixture();
  try {
    const { token } = store.createInvite({ role: "member", createdBy: OWNER_ID });
    const user = await store.acceptInvite({ token, username: "dana", name: "Dana", password: "long enough pw" });

    const member = auth.makeMemberSession(user.id);
    const identified = await auth.identify(reqWith(member));
    assert.equal(identified?.id, user.id);
    assert.equal(identified?.role, "member");
    assert.equal(auth.validSession(member), false, "a member session is never an owner session");

    const owner = auth.makeSession();
    assert.equal((await auth.identify(reqWith(owner)))?.id, OWNER_ID);

    // Re-signing a member payload as an owner-style token doesn't work, nor does swapping the user id.
    const [, exp, , sig] = member.split(".");
    assert.equal(await auth.identify(reqWith(`m1.${exp}.${OWNER_ID}.${sig}`)), null);
    assert.equal(await auth.identify(reqWith(`v1.${exp}.${user.id}.${auth.sign(`v1.${exp}`)}`)), null);
    assert.equal(await auth.identify(reqWith(`m1.${exp}.33333333-3333-4333-8333-333333333333.${sig}`)), null);

    // Disabling the person signs them out at once.
    store.updateUser(user.id, { disabled: true });
    assert.equal(await auth.identify(reqWith(member)), null);
    store.updateUser(user.id, { disabled: false, role: "admin" });
    assert.equal((await auth.identify(reqWith(member)))?.role, "admin", "role changes apply without a new sign-in");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
