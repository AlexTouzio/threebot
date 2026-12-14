// Team mode: the gateway's REST checkpoint for members (team.gate), with fake requests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { environmentPath } from "./environment-routes.mts";
import { readBody } from "./gateway-http.mts";
import { createTeam } from "./team.mts";
import { OWNER_ACTOR, type Actor } from "./team-access.mts";
import { OWNER_ID } from "./team-store.mts";

const BOTS = [
  { slug: "office", projectId: "p-office", mainThreadId: "t-office", workspaceRoot: "/b/office" },
  { slug: "bob-crm", projectId: "p-bob", mainThreadId: "t-bob", workspaceRoot: "/b/bob-crm" },
];

async function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "threebot-gate-"));
  const sent: Array<{ status: number; body: any }> = [];
  const team = createTeam({
    appDir: dir, readBody, environmentPath, log: () => {},
    listBots: async () => BOTS,
    send: (_res, status, body) => { sent.push({ status, body }); },
  });
  const { token } = team.store.createInvite({ role: "member", createdBy: OWNER_ID });
  const alice = await team.store.acceptInvite({ token, username: "alice", name: "Alice", password: "long enough pw" });
  const invite2 = team.store.createInvite({ role: "member", createdBy: OWNER_ID });
  const bob = await team.store.acceptInvite({ token: invite2.token, username: "bob", name: "Bob", password: "long enough pw" });
  // Everyone may chat with the office Bot; Bob's CRM Bot is closed except to the "Sales" role (Bob).
  team.store.saveAccess({
    revision: team.store.accessSet().revision,
    everyone: { office: "chat", "bob-crm": "none" },
    roles: [{ id: "sales", name: "Sales", agents: { "bob-crm": "manage" }, memberIds: [bob.id] }],
  }, { slugs: BOTS.map((b) => b.slug) });
  const ALICE: Actor = { id: alice.id, name: "Alice", role: "member", owner: false };
  function request(method: string, url: string, body?: unknown) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as any;
    req.method = method;
    req.headers = { "content-type": "application/json" };
    const res: any = { statusCode: 200, end: () => res };
    return { req, res, url: new URL(`http://x${url}`) };
  }
  async function gate(actor: Actor, method: string, url: string, body?: unknown) {
    const r = request(method, url, body);
    sent.length = 0;
    const handled = await team.gate(r.req, r.res, r.url, actor);
    return { handled, sent: sent[0], req: r.req, res: r.res };
  }
  return { dir, team, ALICE, bob, gate, cleanup: () => { team.store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("members: admin areas refused, Bot list filtered, owner unaffected", async () => {
  const f = await fixture();
  try {
    for (const [method, url] of [["GET", "/api/vault"], ["PUT", "/api/settings"], ["GET", "/api/machines"], ["POST", "/api/access/password"], ["GET", "/api/bot-map"], ["GET", "/t3/api/providers/auth/x"]]) {
      const r = await f.gate(f.ALICE, method, url);
      assert.equal(r.handled, true, url);
      assert.equal(r.sent.status, 403, url);
    }
    const list = await f.gate(f.ALICE, "GET", "/api/bots");
    assert.deepEqual(list.sent.body.bots.map((b: any) => b.slug), ["office"]);
    assert.equal((await f.gate(f.ALICE, "GET", "/api/bots/bob-crm")).sent.status, 403);
    assert.equal((await f.gate(f.ALICE, "GET", "/api/bots/office")).handled, false);
    assert.equal((await f.gate(f.ALICE, "PUT", "/api/bots/office", {})).sent.status, 403, "chat isn't enough to change settings");
    assert.equal((await f.gate(f.ALICE, "DELETE", "/api/bots/office")).sent.status, 403, "deleting stays admin-only");
    assert.equal((await f.gate(OWNER_ACTOR, "GET", "/api/vault")).handled, false);
  } finally { f.cleanup(); }
});

test("members can't write shared memory or touch others' Bots through body parameters", async () => {
  const f = await fixture();
  try {
    const set = f.team.store.accessSet();
    f.team.store.saveAccess({ revision: set.revision, everyone: { ...set.everyone, office: "manage" }, roles: set.roles }, { slugs: BOTS.map((b) => b.slug) });
    f.team.invalidateBots();
    const shared = await f.gate(f.ALICE, "PUT", "/api/memory", { slug: "office", scope: "shared", text: "x" });
    assert.equal(shared.sent.status, 403);
    const others = await f.gate(f.ALICE, "PUT", "/api/instructions", { slug: "bob-crm", text: "x" });
    assert.equal(others.sent.status, 403);
    const own = await f.gate(f.ALICE, "PUT", "/api/memory", { slug: "office", scope: "bot", text: "hello" });
    assert.equal(own.handled, false);
    // The real handler can still read the body the checkpoint looked at.
    assert.deepEqual(await readBody(own.req), { slug: "office", scope: "bot", text: "hello" });
  } finally { f.cleanup(); }
});

test("members can make Bots on this machine; a new Bot is open to everyone (OpenBot's default)", async () => {
  const f = await fixture();
  try {
    const remote = await f.gate(f.ALICE, "POST", "/api/bots", { name: "X", environmentId: "remote-1" });
    assert.equal(remote.sent.status, 403);
    const created = await f.gate(f.ALICE, "POST", "/api/bots", { name: "Notes" });
    assert.equal(created.handled, false);
    created.res.statusCode = 200;
    created.res.end(JSON.stringify({ slug: "notes" }));
    assert.deepEqual(f.team.store.levelsFor(f.ALICE.id, ["notes"]), { notes: "manage" });
  } finally { f.cleanup(); }
});

test("thread previews only carry the member's threads to the handler", async () => {
  const f = await fixture();
  try {
    f.team.threads.apply({ kind: "snapshot", snapshot: { threads: [{ id: "t-office", projectId: "p-office" }, { id: "t-bob", projectId: "p-bob" }] } });
    const r = await f.gate(f.ALICE, "POST", "/api/thread-previews", { stamps: { "t-office": 1, "t-bob": 2 } });
    assert.equal(r.handled, false);
    assert.deepEqual(await readBody(r.req), { stamps: { "t-office": 1 } });
    assert.equal((await f.gate(f.ALICE, "GET", "/api/thread-meta?thread=t-bob")).sent.status, 403);
    assert.equal((await f.gate(f.ALICE, "GET", "/t3/api/orchestration/threads/t-bob/history")).sent.status, 403);
    assert.equal((await f.gate(f.ALICE, "GET", "/t3/api/orchestration/threads/t-office/history")).handled, false);
  } finally { f.cleanup(); }
});

test("rooms: open to members; adding a Bot needs chat on it; deleting stays admin-only", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.gate(f.ALICE, "GET", "/api/rooms")).handled, false);
    assert.equal((await f.gate(f.ALICE, "POST", "/api/rooms", { name: "x", members: ["office", "bob-crm"] })).sent.status, 403);
    assert.equal((await f.gate(f.ALICE, "POST", "/api/rooms/r1/messages", { text: "hi" })).handled, false);
    assert.equal((await f.gate(f.ALICE, "DELETE", "/api/rooms/r1")).sent.status, 403);
  } finally { f.cleanup(); }
});

test("a disabled member is signed out mid-session", async () => {
  const f = await fixture();
  try {
    f.team.store.updateUser(f.ALICE.id, { disabled: true });
    const r = await f.gate(f.ALICE, "GET", "/api/settings");
    assert.equal(r.sent.status, 401);
  } finally { f.cleanup(); }
});
