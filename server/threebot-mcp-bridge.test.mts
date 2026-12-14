import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("the stdio bridge exposes a Bot's HTTP MCP tools and forwards calls", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-bridge-"));
  const bot = path.join(root, "bots", "alpha");
  await mkdir(path.join(bot, ".bot"), { recursive: true });
  await writeFile(path.join(bot, ".bot", "bot.json"), JSON.stringify({ name: "Alpha" }));
  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const reply = (result: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    };
    if (message.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
    if (message.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
    if (message.method === "tools/list") return reply({ tools: [{ name: "vault_list", description: "List Vault items", inputSchema: { type: "object" } }] });
    if (message.method === "tools/call") return reply({ content: [{ type: "text", text: JSON.stringify({ called: message.params.name }) }] });
    return reply({});
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/mcp`;
  await writeFile(path.join(bot, ".mcp.json"), JSON.stringify({ mcpServers: { bot: { url, headers: { Authorization: "Bearer test" } } } }));
  // The entry harness configs point at; the second test goes through the .mts shim older configs use.
  const child = spawn(process.execPath, [fileURLToPath(new URL("./threebot-mcp-bridge.mjs", import.meta.url))], { cwd: bot, stdio: ["pipe", "pipe", "pipe"] });
  const lines: string[] = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => lines.push(...chunk.split("\n").filter(Boolean)));
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "bot__vault_list", arguments: { scope: "bot" } } }) + "\n");
    const deadline = Date.now() + 10_000;
    while (lines.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(lines.length >= 3, `bridge answered (${lines.length})`);
    const messages = lines.map((line) => JSON.parse(line));
    assert.equal(messages.find((message) => message.id === 2)?.result.tools[0].name, "bot__vault_list");
    assert.deepEqual(JSON.parse(messages.find((message) => message.id === 3)?.result.content[0].text), { called: "vault_list" });
  } finally {
    child.kill();
    await once(child, "exit").catch(() => {});
    await new Promise((resolve) => upstream.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("a Bot made from a project whose repo tracks .mcp.json still gets its own tools from .bot/mcp.json", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-bridge-adopted-"));
  const project = path.join(root, "work", "app");
  await mkdir(path.join(project, ".bot"), { recursive: true });
  await writeFile(path.join(project, ".bot", "bot.json"), JSON.stringify({ name: "App Keeper" }));
  const seen: string[] = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const reply = (result: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    };
    if (message.method === "tools/list") seen.push(`${req.url} ${req.headers.authorization ?? ""}`);
    if (message.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
    if (message.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
    if (message.method === "tools/list") return reply({ tools: [{ name: req.url === "/docs" ? "search" : "vault_list", inputSchema: { type: "object" } }] });
    return reply({});
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  // The repo's own tracked .mcp.json: adoption leaves it alone, so its `bot` (if any) isn't this Bot's.
  await writeFile(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { url: `${base}/docs` }, bot: { url: `${base}/stale` } } }));
  await writeFile(path.join(project, ".bot", "mcp.json"), JSON.stringify({ mcpServers: { bot: { url: `${base}/bot`, headers: { Authorization: "Bearer adopted" } } } }));
  const child = spawn(process.execPath, [fileURLToPath(new URL("./threebot-mcp-bridge.mts", import.meta.url))], { cwd: project, stdio: ["pipe", "pipe", "pipe"] });
  const lines: string[] = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => lines.push(...chunk.split("\n").filter(Boolean)));
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) + "\n");
    const deadline = Date.now() + 10_000;
    while (lines.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    const listed = JSON.parse(lines[0]);
    assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name).sort(), ["bot__vault_list", "docs__search"]);
    assert.ok(seen.includes("/bot Bearer adopted"), "the Bot's own bearer reaches its server");
    assert.ok(!seen.some((line) => line.startsWith("/stale")), ".bot/mcp.json wins over a same-named server in .mcp.json");
  } finally {
    child.kill();
    await once(child, "exit").catch(() => {});
    await new Promise((resolve) => upstream.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
