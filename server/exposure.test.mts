import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { WebSocket } from 'ws';
import { startTestGateway } from '../scripts/fixture-gateway.mts';
import { exposureConfig, landingPath } from './exposure.mts';

function startGateway(env: Record<string, string>) {
  return startTestGateway(async (root) => {
    await mkdir(path.join(root, 'dist/welcome/img'), { recursive: true });
    await writeFile(path.join(root, 'dist/index.html'), 'APP SHELL');
    await writeFile(path.join(root, 'dist/welcome/index.html'), 'LANDING');
    await writeFile(path.join(root, 'dist/welcome/img/ball.webp'), 'BALL');
  }, env);
}
const get = (port: number, url: string, headers: Record<string, string> = {}, method = 'GET') => fetch(`http://127.0.0.1:${port}${url}`, { headers, method, redirect: 'manual' });
const you = { 'tailscale-user-login': 'me@example.com' };
const socketStatus = (port: number, headers: Record<string, string>) => new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/t3/ws`, { headers });
  ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode); ws.terminate(); });
  ws.on('open', () => { resolve('open'); ws.terminate(); });
  ws.on('error', () => resolve('error'));
});

describe('landing-only mode', () => {
  let gateway: Awaited<ReturnType<typeof startGateway>>;
  before(async () => { gateway = await startGateway({ PUBLIC_LANDING_ONLY: 'true', APP_URL: 'https://bot.example.com' }); });
  after(() => gateway?.stop());

  test('the public port shows the landing page and nothing else', async () => {
    assert.equal(await (await get(gateway.port, '/')).text(), 'LANDING');
    assert.equal(await (await get(gateway.port, '/welcome/')).text(), 'LANDING');
    assert.equal(await (await get(gateway.port, '/welcome/img/ball.webp')).text(), 'BALL');
    for (const url of ['/index.html', '/sw.js', '/login', '/assets/index.js', '/api/session', '/api/bots', '/t3/ws', '/t3/api/anything']) {
      assert.equal((await get(gateway.port, url)).status, 404, url);
    }
    assert.equal((await get(gateway.port, '/api/bots', you)).status, 404, 'a Tailscale header means nothing on the public port');
    assert.equal((await get(gateway.port, '/', {}, 'POST')).status, 404);
  });

  test('sockets on the public port are refused outright', async () => {
    assert.equal(await socketStatus(gateway.port, you), 404);
  });

  test("the Bots' local tool server stays reachable locally and never through Cloudflare", async () => {
    assert.notEqual((await get(gateway.port, '/mcp/bot', { authorization: 'Bearer fixture-only' }, 'POST')).status, 404);
    assert.equal((await get(gateway.port, '/mcp/bot', { 'cf-ray': 'x', authorization: 'Bearer fixture-only' }, 'POST')).status, 404);
  });

  test('the tailnet port serves the app to you and only you', async () => {
    assert.equal(await (await get(gateway.tailnet, '/')).text(), 'APP SHELL');
    assert.equal((await get(gateway.tailnet, '/api/bots', you)).status, 200);
    assert.equal((await get(gateway.tailnet, '/api/bots', { 'tailscale-user-login': 'ME@example.com ' })).status, 200);
    assert.equal((await get(gateway.tailnet, '/api/bots')).status, 401);
    assert.equal((await get(gateway.tailnet, '/api/bots', { 'tailscale-user-login': 'guest@example.com' })).status, 401);
    assert.equal((await get(gateway.tailnet, '/api/bots', { 'cf-access-jwt-assertion': 'a.b.c' })).status, 401);
    assert.equal(await socketStatus(gateway.tailnet, {}), 401);
    assert.equal(await socketStatus(gateway.tailnet, { ...you, origin: 'https://example.com' }), 403);
  });

  test('signing out on the tailnet stays on the tailnet', async () => {
    const config = await (await get(gateway.tailnet, '/api/config', you)).json();
    assert.equal(config.accessLogout, false);
  });

  test('the configured public origin is withheld when it only serves the landing page', async () => {
    const access = await (await get(gateway.tailnet, '/api/access', you)).json();
    assert.equal(access.landingOnly, true);
    assert.equal(access.cloudflareAccess.url, null);
  });
});

test('with the switch off, the public port behaves as before', async () => {
  const gateway = await startGateway({ APP_URL: 'https://user:fixture@bot.example.com/path?token=fixture#secret' });
  try {
    assert.equal(await (await get(gateway.port, '/')).text(), 'APP SHELL');
    assert.equal((await get(gateway.port, '/api/bots')).status, 401);
    assert.equal((await get(gateway.port, '/api/bots', you)).status, 401, 'a Tailscale header means nothing on the public port');
    assert.equal(await socketStatus(gateway.port, you), 401);
    const access = await (await get(gateway.tailnet, '/api/access', you)).json();
    assert.equal(access.landingOnly, false);
    assert.deepEqual(access.cloudflareAccess, { emails: ['me@example.com'], url: 'https://bot.example.com' });
  } finally { await gateway.stop(); }
});

test('configuration is explicit', () => {
  assert.deepEqual(exposureConfig({}), { tailnetPort: 0, tailnetUsers: new Set(), landingOnly: false });
  assert.deepEqual([...exposureConfig({ TAILNET_USERS: ' A@b.com, c@d.com ' }).tailnetUsers], ['a@b.com', 'c@d.com']);
  assert.equal(exposureConfig({ PUBLIC_LANDING_ONLY: '1' }).landingOnly, false);
  for (const url of ['/', '/welcome/', '/welcome/img/x.webp']) assert.equal(landingPath(url), true, url);
  for (const url of ['/welcome/../api/bots', '/welcome/img/../../sw.js', '/welcome/img/.env', '/index.html']) assert.equal(landingPath(url), false, url);
});
