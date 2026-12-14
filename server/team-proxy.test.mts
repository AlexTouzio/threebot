// Team mode end to end through the real T3 socket proxy: a member's browser ↔ gateway proxy ↔ a fake T3.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { upgradeT3 } from "./t3-proxy.mts";
import { buildView, createThreadIndex, type Actor } from "./team-access.mts";
import { createMemberRpcFilter } from "./team-ws.mts";

const ALICE: Actor = { id: "11111111-1111-4111-8111-111111111111", name: "Alice", role: "member", owner: false };

function listen(server: http.Server) {
  return new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

test("a member's socket only reaches T3 for their Bots, and streams come back filtered", async (t) => {
  // Fake T3: records requests; answers subscribeShell with everyone's threads.
  const received: any[] = [];
  const t3 = http.createServer();
  const t3wss = new WebSocketServer({ server: t3 });
  t3wss.on("connection", (socket) => {
    socket.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      received.push(msg);
      if (msg._tag === "Request" && msg.tag === "orchestration.subscribeShell") {
        socket.send(JSON.stringify({
          _tag: "Chunk", requestId: msg.id,
          values: [{
            kind: "snapshot",
            snapshot: {
              projects: [{ id: "p-office" }, { id: "p-bob" }],
              threads: [{ id: "t-office", projectId: "p-office", title: "Office" }, { id: "t-bob", projectId: "p-bob", title: "Bob payroll" }],
            },
          }],
        }));
      }
    });
  });
  const t3Port = await listen(t3);

  const threads = createThreadIndex();
  threads.apply({ kind: "snapshot", snapshot: { threads: [{ id: "t-office", projectId: "p-office" }, { id: "t-bob", projectId: "p-bob" }] } });
  const bots = [{ slug: "office", projectId: "p-office" }, { slug: "bob-crm", projectId: "p-bob" }];
  const access = new Map([["bob-crm", { slug: "bob-crm", ownerId: "bob", visibility: "private" as const }]]);

  const gateway = http.createServer();
  gateway.on("upgrade", (req, socket, head) => {
    void upgradeT3(req, socket, head, new URL(req.url!, "http://x"), {
      authed: async () => true,
      resolveEnvironment: async () => ({ baseUrl: `http://127.0.0.1:${t3Port}`, token: "t3-token" }) as any,
      memberFilter: async () => createMemberRpcFilter({ viewFor: (granted) => buildView({ actor: ALICE, bots, access, threads, granted }) }),
    });
  });
  const gwPort = await listen(gateway);
  t.after(() => { t3wss.close(); t3.close(); gateway.close(); });

  const client = new WebSocket(`ws://127.0.0.1:${gwPort}/t3/ws`);
  const inbox: any[] = [];
  client.on("message", (data) => inbox.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => { client.once("open", resolve); client.once("error", reject); });
  const until = async (pred: () => boolean) => {
    for (let i = 0; i < 100 && !pred(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(pred(), "timed out");
  };

  // 1. Asking for Bob's private thread never reaches T3; the member gets a failure.
  client.send(JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.subscribeThread", payload: { threadId: "t-bob" }, headers: [] }));
  await until(() => inbox.some((m) => m.requestId === "1"));
  assert.equal(inbox.find((m) => m.requestId === "1").exit._tag, "Failure");

  // 2. A message to a shared Bot reaches T3 with the member's name on it.
  client.send(JSON.stringify({ _tag: "Request", id: "2", tag: "orchestration.dispatchCommand", payload: { type: "message.dispatch", threadId: "t-office", text: "draft the newsletter" }, headers: [] }));
  // 3. The shell stream comes back without Bob's Bot.
  client.send(JSON.stringify({ _tag: "Request", id: "3", tag: "orchestration.subscribeShell", payload: {}, headers: [] }));
  await until(() => inbox.some((m) => m.requestId === "3" && m._tag === "Chunk"));
  client.close();

  assert.ok(!received.some((m) => m.id === "1"), "the refused request must not reach T3");
  const dispatched = received.find((m) => m.id === "2");
  assert.equal(dispatched.payload.text, "[Alice] draft the newsletter");
  const chunk = inbox.find((m) => m.requestId === "3" && m._tag === "Chunk");
  assert.deepEqual(chunk.values[0].snapshot.threads.map((th: any) => th.id), ["t-office"]);
  assert.deepEqual(chunk.values[0].snapshot.projects.map((p: any) => p.id), ["p-office"]);
  assert.doesNotMatch(JSON.stringify(inbox), /payroll/);
});

test("members can't open another machine's socket or the screen stream", async (t) => {
  const gateway = http.createServer();
  gateway.on("upgrade", (req, socket, head) => {
    void upgradeT3(req, socket, head, new URL(req.url!, "http://x"), {
      authed: async () => true,
      resolveEnvironment: async () => { throw new Error("must not be reached"); },
      memberFilter: async () => createMemberRpcFilter({ viewFor: () => buildView({ actor: ALICE, bots: [], access: new Map(), threads: createThreadIndex() }) }),
    });
  });
  const port = await listen(gateway);
  t.after(() => gateway.close());
  for (const p of ["/t3/environments/remote-1/ws", "/t3/api/preview-stream/ws"]) {
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${p}`);
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("error", () => resolve(-1));
      ws.on("open", () => { ws.close(); resolve(101); });
    });
    assert.equal(status, 403, p);
  }
});
