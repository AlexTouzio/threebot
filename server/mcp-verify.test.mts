import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { McpVerifyError, verifyMcpServer, type VerifyServer } from './mcp-verify.mts';

const SECRET = 'sk-verify-never-shown-123';

/** A stdio MCP server that answers only the handshake, with faults for each failure path. */
const STDIO_FIXTURE = String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const mode = process.env.FIXTURE_MODE || 'ok';
if (mode === 'no-gateway-env' && (process.env.T3_TOKEN || process.env.BOT_PASSWORD)) process.exit(5);
if (mode === 'crash') { console.error('failed near ${SECRET}'); process.exit(7); }
if (mode === 'hang') { fs.writeFileSync(process.env.PID_FILE, String(process.pid)); setInterval(() => {}, 1000); }
if (mode === 'launcher') { require('node:child_process').spawn(process.execPath, [__filename], { env: { ...process.env, FIXTURE_MODE: 'hang' }, stdio: 'ignore' }); setInterval(() => {}, 1000); }
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (mode === 'hang' || mode === 'launcher') return;
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    if (mode === 'need-env' && process.env.TEST_TOKEN !== 'abc') process.exit(3);
    if (mode === 'fine') process.stdout.write('not json\n');
    else if (mode === 'bare-init') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\n');
    else process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id,
      result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } }) + '\n');
  } else if (message.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id,
      result: { tools: [{ name: 'one' }, { name: 'two' }, { name: 'three' }] } }) + '\n');
  }
});
`;

async function stdioFixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'mcp-verify-'));
  const file = path.join(dir, 'server.cjs');
  await writeFile(file, STDIO_FIXTURE);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return file;
}

const safe = (value: unknown) => assert.equal(JSON.stringify(value).includes(SECRET), false, 'no secret may appear in an answer or error');

test('a stdio server passes when initialize and tools/list answer', async (t) => {
  const fixture = await stdioFixture(t);
  const report = await verifyMcpServer({ command: process.execPath, args: [fixture], env: { FIXTURE_MODE: 'ok' } });
  assert.deepEqual(report, {
    status: 'ok', transport: 'stdio', authenticated: true, withheld: [], toolCount: 3, protocolVersion: '2025-06-18',
  });
  safe(report);
});

test('stored secrets are reused only when the caller has the value, and are never reported', async (t) => {
  const fixture = await stdioFixture(t);
  const report = await verifyMcpServer({ command: process.execPath, args: [fixture], env: {
    FIXTURE_MODE: 'need-env', TEST_TOKEN: { stored: true }, OTHER: { stored: true },
  } }, { storedSecrets: { TEST_TOKEN: 'abc' } });
  assert.equal(report.status, 'ok');
  assert.deepEqual(report.withheld, ['OTHER']);
  safe(report);

  // Without the stored value the command can't start, so the failure is an actionable, secret-free error.
  await assert.rejects(verifyMcpServer({ command: process.execPath, args: [fixture], env: { FIXTURE_MODE: 'need-env', TEST_TOKEN: { stored: true } } }),
    (error: unknown) => {
      assert.ok(error instanceof McpVerifyError);
      assert.equal(error.code, 'exit');
      assert.match(error.message, /exit code 3/);
      safe(error.message);
      return true;
    });
});

test('a bad command, a crash and invalid output become fixed errors with no stderr', async (t) => {
  const fixture = await stdioFixture(t);
  const cases: { server: VerifyServer; code: string; pattern: RegExp }[] = [
    { server: { command: 'threebot-command-that-does-not-exist', env: { FIXTURE_MODE: 'ok' } }, code: 'spawn', pattern: /Couldn't start the command/ },
    { server: { command: process.execPath, args: [fixture], env: { FIXTURE_MODE: 'crash' } }, code: 'exit', pattern: /exit code 7/ },
    { server: { command: process.execPath, args: [fixture], env: { FIXTURE_MODE: 'fine' } }, code: 'protocol', pattern: /isn't MCP JSON-RPC/ },
  ];
  for (const { server, code, pattern } of cases) {
    await assert.rejects(verifyMcpServer(server), (error: unknown) => {
      assert.ok(error instanceof McpVerifyError);
      assert.equal(error.code, code);
      assert.match(error.message, pattern);
      safe(error.message);
      return true;
    });
  }
});

test('a timeout is bounded and the child is killed, not left behind', { timeout: 8000 }, async (t) => {
  const fixture = await stdioFixture(t);
  const dir = path.dirname(fixture);
  const pidFile = path.join(dir, 'pid');
  const started = Date.now();
  // Give a cold child time to write its pid under parallel load, keeping the same total bound.
  const timeoutMs = 1000;
  await assert.rejects(verifyMcpServer({ command: process.execPath, args: [fixture], env: { FIXTURE_MODE: 'hang', PID_FILE: pidFile } }, { timeoutMs }),
    (error: unknown) => {
      assert.ok(error instanceof McpVerifyError);
      assert.equal(error.code, 'timeout');
      assert.match(error.message, /in 1s\./);
      return true;
    });
  assert.ok(Date.now() - started < 4000, 'the handshake is bounded');
  const pid = Number(await readFile(pidFile, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the fixture process is gone');
});

type Recorded = { method: string | undefined; path: string; headers: http.IncomingHttpHeaders; body: any };

async function httpFixture(t: TestContext, mode: 'ok' | 'auth' | 'forbidden' | 'oauth' | 'server-error' | 'bad-json' | 'hang' | 'leaky' = 'ok') {
  const requests: Recorded[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    requests.push({ method: body?.method, path: req.url!, headers: req.headers, body });
    if (mode === 'auth' || mode === 'forbidden') {
      res.writeHead(mode === 'auth' ? 401 : 403, { 'content-type': 'application/json', 'www-authenticate': 'Bearer realm="fixture"' });
      res.end(JSON.stringify({ error: SECRET }));
      return;
    }
    if (mode === 'oauth' && body.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32001, message: SECRET } }));
      return;
    }
    if (mode === 'server-error') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: SECRET }));
      return;
    }
    if (mode === 'hang') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      return;
    }
    if (mode === 'bad-json') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`not json ${SECRET}`);
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'verify-session' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: mode === 'leaky' ? SECRET : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } }));
      return;
    }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: mode === 'leaky' ? [{ name: SECRET }] : [{ name: 'one' }, { name: 'two' }] } }));
      return;
    }
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: SECRET } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return { url, requests };
}

test('an http server gets initialize, the notification and tools/list with its own headers', async (t) => {
  const { url, requests } = await httpFixture(t);
  const report = await verifyMcpServer({ url, headers: { Authorization: { secret: `Bearer ${SECRET}` }, 'X-Team': 'blue' } });
  assert.deepEqual(report, {
    status: 'ok', transport: 'http', authenticated: true, withheld: [], toolCount: 2, protocolVersion: '2025-06-18',
  });
  safe(report);
  assert.deepEqual(requests.map((entry) => [entry.method, entry.path]), [['initialize', '/mcp'], ['notifications/initialized', '/mcp'], ['tools/list', '/mcp'], [undefined, '/mcp']]);
  const [initialize, initialized, listed, removed] = requests;
  assert.equal(initialize.headers.authorization, `Bearer ${SECRET}`);
  assert.equal(initialize.headers['x-team'], 'blue');
  assert.equal(initialize.headers.accept, 'application/json, text/event-stream');
  assert.equal(initialize.headers['mcp-session-id'], undefined);
  assert.equal(initialized.headers['mcp-session-id'], 'verify-session');
  assert.equal(listed.headers['mcp-session-id'], 'verify-session');
  assert.equal(listed.headers['mcp-protocol-version'], '2025-06-18');
  assert.equal(removed.headers['mcp-session-id'], 'verify-session');
});

test('a 401, 403 or OAuth error is a sign-in, not an unreachable server', async (t) => {
  for (const mode of ['auth', 'forbidden', 'oauth'] as const) {
    const { url } = await httpFixture(t, mode);
    const report = await verifyMcpServer({ url, headers: { Authorization: { stored: true } } });
    assert.equal(report.status, 'auth-required');
    assert.equal(report.authenticated, false);
    assert.equal(report.toolCount, 0);
    assert.deepEqual(report.withheld, ['Authorization']);
    safe(report);
  }
});

test('a server cannot put a secret into an echoed protocol version or tool name', async (t) => {
  const { url } = await httpFixture(t, 'leaky');
  const report = await verifyMcpServer({ url, headers: { Authorization: { secret: `Bearer ${SECRET}` } } });
  assert.equal(report.status, 'ok');
  assert.equal(report.protocolVersion, '2025-03-26');
  assert.equal(report.toolCount, 1);
  safe(report);
});

test('an http handshake has a bounded timeout too', { timeout: 8000 }, async (t) => {
  const { url } = await httpFixture(t, 'hang');
  const started = Date.now();
  await assert.rejects(verifyMcpServer({ url }, { timeoutMs: 250 }), (error: unknown) => {
    assert.ok(error instanceof McpVerifyError);
    assert.equal(error.code, 'timeout');
    assert.match(error.message, /250ms/);
    return true;
  });
  assert.ok(Date.now() - started < 4000, 'the handshake is bounded');
});

test('an http failure and bad framing are fixed errors without the response body', async (t) => {
  const failed = await httpFixture(t, 'server-error');
  await assert.rejects(verifyMcpServer({ url: failed.url }), (error: unknown) => {
    assert.ok(error instanceof McpVerifyError);
    assert.equal(error.code, 'http');
    assert.match(error.message, /HTTP 500/);
    safe(error.message);
    return true;
  });
  const malformed = await httpFixture(t, 'bad-json');
  await assert.rejects(verifyMcpServer({ url: malformed.url }), (error: unknown) => {
    assert.ok(error instanceof McpVerifyError);
    assert.equal(error.code, 'protocol');
    safe(error.message);
    return true;
  });
});

test('a malformed URL or unreachable host is refused before or without leaking it', async () => {
  for (const [url, pattern] of [
    ['not a url', /must start with http/],
    ['ftp://example.test/mcp', /must start with http/],
    [`https://user:${SECRET}@127.0.0.1:1/mcp`, /Couldn't reach the server/],
  ] as const) {
    await assert.rejects(verifyMcpServer({ url }), (error: unknown) => {
      assert.ok(error instanceof McpVerifyError);
      assert.match(error.message, pattern);
      safe(error.message);
      return true;
    });
  }
});

test("the gateway's own credentials never reach a tested server", async (t) => {
  const saved = { T3_TOKEN: process.env.T3_TOKEN, BOT_PASSWORD: process.env.BOT_PASSWORD, THREEBOT_VERIFY_OK: process.env.THREEBOT_VERIFY_OK };
  process.env.T3_TOKEN = SECRET; process.env.BOT_PASSWORD = SECRET;
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const fixture = await stdioFixture(t);
  // The child would exit 5 if it saw either one.
  assert.equal((await verifyMcpServer({ command: process.execPath, args: [fixture], env: { FIXTURE_MODE: 'no-gateway-env' } })).status, 'ok');
  // A header can't pull them in through ${...} either: the reference stays literal.
  const { url, requests } = await httpFixture(t);
  await verifyMcpServer({ url, headers: { Authorization: 'Bearer ${T3_TOKEN}', 'X-Pass': '${BOT_PASSWORD}' } });
  assert.equal(requests[0].headers.authorization, 'Bearer ${T3_TOKEN}');
  assert.equal(requests[0].headers['x-pass'], '${BOT_PASSWORD}');
});

test('a launcher and the server it started are both stopped', { timeout: 8000, skip: process.platform === 'win32' }, async (t) => {
  const fixture = await stdioFixture(t);
  const pidFile = path.join(path.dirname(fixture), 'grandchild');
  await assert.rejects(verifyMcpServer({ command: process.execPath, args: [fixture], env: { FIXTURE_MODE: 'launcher', PID_FILE: pidFile } }, { timeoutMs: 500 }), /didn't answer/);
  const pid = Number(await readFile(pidFile, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 0);
  // A killed process can take a moment to be reaped once its launcher is gone; it must go, not just be signalled.
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (const deadline = Date.now() + 3000; alive() && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(), false, 'the server the launcher started is gone too');
});

test('an initialize answer without a protocol version is not a passing check', async (t) => {
  const fixture = await stdioFixture(t);
  await assert.rejects(verifyMcpServer({ command: process.execPath, args: [fixture], env: { FIXTURE_MODE: 'bare-init' } }), /didn't answer initialize like an MCP server/);
});
