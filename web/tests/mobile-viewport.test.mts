import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';

// The phone's keyboard and viewport (lib/appViewport.ts), the chat's anchoring above the composer
// (lib/chatScroll.ts), the request card a link names and the history the back swipe reads. The
// geometry itself is checked on the fixture in headless Chrome.
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' }, ssr: { noExternal: true },
  plugins: [{
    name: 'mobile-viewport-test', resolveId: (id) => id.endsWith('virtual:mobile-viewport') ? '\0mobile-viewport' : undefined,
    load: (id) => id === '\0mobile-viewport' ? `
      export { appViewport, trackAppViewport, KEYBOARD_MIN_HEIGHT } from ${JSON.stringify(`${src}lib/appViewport.ts`)};
      export { bottomAnchoredTop, NEAR_LATEST } from ${JSON.stringify(`${src}lib/chatScroll.ts`)};
      export { requestEntryId } from ${JSON.stringify(`${src}lib/runtimeRequests.ts`)};
      export { pushNavigation, replaceNavigation, viewBelow } from ${JSON.stringify(`${src}lib/navigation.ts`)};
      export { appRouteUrl, parseAppRoute } from ${JSON.stringify(`${src}../../shared/deep-link.mts`)};` : undefined,
  }],
  build: { ssr: 'virtual:mobile-viewport', write: false },
});
const dir = await mkdtemp(join(tmpdir(), 'bot-mobile-viewport-'));
const file = join(dir, 'entry.mjs');
await writeFile(file, entryChunk(bundle).code);
const lib = await import(pathToFileURL(file).href);
after(() => rm(dir, { recursive: true }));

const phone = { innerWidth: 390, innerHeight: 844, height: 844, offsetTop: 0, scale: 1, editing: false };

test('a Home Screen launch reserves the iOS status bar and keeps the device safe areas available', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const window = new Window();
  try {
    const doc = new window.DOMParser().parseFromString(html, 'text/html');
    const meta = (name: string) => doc.querySelector(`meta[name="${name}"]`)?.getAttribute('content');
    assert.equal(meta('apple-mobile-web-app-capable'), 'yes');
    assert.equal(meta('apple-mobile-web-app-status-bar-style'), 'default');
    assert.match(meta('viewport') ?? '', /viewport-fit=cover/);
  } finally { await window.happyDOM.close(); }
});

test('an iOS keyboard covers the page: the shell sits on what is left above it', () => {
  const tallest = new Map();
  assert.deepEqual(lib.appViewport(phone, tallest), { height: 844, top: 0, keyboard: false });
  // The layout viewport stays; the visual one shrinks and may scroll.
  assert.deepEqual(lib.appViewport({ ...phone, height: 508.4, offsetTop: 12.2, editing: true }, tallest), { height: 508, top: 12, keyboard: true });
});

test('an Android keyboard resizes the layout: still a keyboard, against the tallest height seen', () => {
  const tallest = new Map();
  lib.appViewport(phone, tallest);
  assert.equal(lib.appViewport({ ...phone, innerHeight: 520, height: 520, editing: true }, tallest).keyboard, true);
});

test('a shorter viewport without a text field focused is browser chrome, not a keyboard', () => {
  const tallest = new Map();
  lib.appViewport(phone, tallest);
  assert.equal(lib.appViewport({ ...phone, height: 500 }, tallest).keyboard, false, 'nothing focused');
  assert.equal(lib.appViewport({ ...phone, height: 844 - lib.KEYBOARD_MIN_HEIGHT + 1, editing: true }, tallest).keyboard, false, 'the toolbar showing');
});

test('pinch zoom leaves the shell alone, and a rotation starts its own baseline', () => {
  const tallest = new Map();
  lib.appViewport(phone, tallest);
  assert.equal(lib.appViewport({ ...phone, height: 400, scale: 2 }, tallest), null);
  const landscape = { innerWidth: 844, innerHeight: 390, height: 390, offsetTop: 0, scale: 1, editing: true };
  assert.equal(lib.appViewport(landscape, tallest).keyboard, false, 'landscape is shorter, not a keyboard');
  assert.equal(lib.appViewport({ ...landscape, height: 200 }, tallest).keyboard, true);
});

test('the tracker sizes the shell on a phone, marks the keyboard, and lets go on a wide window', async () => {
  const window = domWindow(new Window({ url: 'http://viewport.test', width: 390, height: 844 }));
  for (const key of ['HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement']) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  const visual = Object.assign(new window.EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: visual });
  let narrow = true;
  const query = Object.defineProperty(new window.EventTarget(), 'matches', { get: () => narrow });
  window.matchMedia = (() => query) as unknown as typeof window.matchMedia;
  const root = window.document.documentElement;
  const frame = () => new Promise((resolve) => window.requestAnimationFrame(resolve));
  const stop = lib.trackAppViewport(window);
  assert.equal(root.style.getPropertyValue('--app-height'), '844px');
  assert.equal(root.dataset.keyboard, undefined);

  const input = window.document.createElement('textarea');
  window.document.body.append(input);
  input.focus();
  Object.assign(visual, { height: 500, offsetTop: 0 });
  visual.dispatchEvent(new window.Event('resize'));
  await frame(); await frame();
  assert.equal(root.style.getPropertyValue('--app-height'), '500px');
  assert.equal(root.dataset.keyboard, 'open');

  // Resuming an installed app may restore a different viewport without resize or scroll.
  Object.assign(visual, { height: 510, offsetTop: 18 });
  window.dispatchEvent(new window.Event('pageshow'));
  await frame();
  assert.equal(root.style.getPropertyValue('--app-top'), '18px');
  assert.equal(root.style.getPropertyValue('--app-height'), '510px');
  Object.assign(visual, { height: 844, offsetTop: 0 });
  window.document.dispatchEvent(new window.Event('visibilitychange'));
  await frame();
  assert.equal(root.style.getPropertyValue('--app-top'), '0px');
  assert.equal(root.style.getPropertyValue('--app-height'), '844px');
  assert.equal(root.dataset.keyboard, undefined);

  narrow = false;
  query.dispatchEvent(new window.Event('change'));
  await frame(); await frame();
  assert.equal(root.style.getPropertyValue('--app-height'), '', 'a desktop window keeps its own layout');
  assert.equal(root.dataset.keyboard, undefined);

  narrow = true;
  query.dispatchEvent(new window.Event('change'));
  await frame(); await frame();
  stop();
  window.dispatchEvent(new window.Event('pageshow'));
  window.document.dispatchEvent(new window.Event('visibilitychange'));
  await frame();
  assert.equal(root.style.getPropertyValue('--app-height'), '', 'stopping clears the shell size');
  await window.happyDOM.close();
});

test('near the latest message the chat keeps its distance from the bottom when its height changes', () => {
  // 60px from the bottom; the keyboard takes 344px.
  assert.equal(lib.bottomAnchoredTop({ top: 1940, scrollHeight: 2800, clientHeight: 800 }, { scrollHeight: 2800, clientHeight: 456 }), 2284);
  assert.equal(lib.bottomAnchoredTop({ top: 2000, scrollHeight: 2800, clientHeight: 800 }, { scrollHeight: 2800, clientHeight: 456 }), 2344, 'at the bottom, stays at it');
  // Further up than NEAR_LATEST: the top holds.
  assert.equal(lib.bottomAnchoredTop({ top: 2000 - lib.NEAR_LATEST - 1, scrollHeight: 2800, clientHeight: 800 }, { scrollHeight: 2800, clientHeight: 456 }), null);
  assert.equal(lib.bottomAnchoredTop({ top: 1940, scrollHeight: 2800, clientHeight: 800 }, { scrollHeight: 2900, clientHeight: 800 }), null, 'new content is not a resize');
  assert.equal(lib.bottomAnchoredTop({ top: 0, scrollHeight: 300, clientHeight: 300 }, { scrollHeight: 300, clientHeight: 200 }), 100);
  assert.equal(lib.bottomAnchoredTop({ top: 400, scrollHeight: 2800, clientHeight: 800 }, { scrollHeight: 0, clientHeight: 0 }), null, 'a hidden scroller keeps its place');
});

test("a request link finds its card: the exact id first, then with or without the provider's prefix", () => {
  const item = (requestId) => ({ requestId });
  const entries = [
    { kind: 'message', id: 'm1' },
    { kind: 'approval', id: 'a1', item: item('codex:req-1') },
    { kind: 'question', id: 'q1', item: item('other'), request: { id: 'req-2' } },
    { kind: 'secret', id: 's1', item: item('req-3') },
    { kind: 'approval', id: 'a2', item: item('x-req-3') },
  ];
  assert.equal(lib.requestEntryId(entries, 'req-1'), 'a1');
  assert.equal(lib.requestEntryId(entries, 'req-2'), 'q1');
  assert.equal(lib.requestEntryId(entries, 'req-3'), 's1', 'an exact match beats a later suffix match');
  assert.equal(lib.requestEntryId(entries, 'missing'), null);
});

test('links: a room, a main thread, a side thread, a thread on another machine and a request card', () => {
  assert.equal(lib.appRouteUrl({ room: 'team-room', bot: 'alpha' }), '/?room=team-room');
  assert.equal(lib.appRouteUrl({ bot: 'alpha' }), '/?bot=alpha');
  assert.equal(lib.appRouteUrl({ bot: 'alpha', thread: 'side-1', request: 'r-1' }), '/?bot=alpha&thread=side-1&request=r-1');
  assert.equal(lib.appRouteUrl({ bot: 'alpha', thread: 't', environment: 'env-2' }), '/?bot=alpha&thread=t&environment=env-2');
  assert.equal(lib.appRouteUrl({ bot: 'alpha', thread: 't', environment: 'local' }), '/?bot=alpha&thread=t', 'this machine is implied');
  assert.equal(lib.appRouteUrl({ bot: 'alpha', environment: 'env-2' }), '/?bot=alpha', 'a machine needs a thread');
  assert.equal(lib.appRouteUrl({ bot: 'archived:old-main' }), '/?bot=archived%3Aold-main');
  assert.equal(lib.appRouteUrl({ bot: '../x' }), '/');
  for (const route of [{ bot: 'alpha', thread: 'side-1', environment: 'env-2', request: 'codex:r.1' }, { room: 'r1' }, { bot: 'archived:old-main' }]) {
    const parsed = lib.parseAppRoute(lib.appRouteUrl(route).slice(1));
    assert.deepEqual(Object.fromEntries(Object.entries(parsed).filter(([, v]) => v)), route, 'round trip');
  }
  assert.deepEqual(lib.parseAppRoute('?bot=alpha&environment=env-2&request=a%20b'), { bot: 'alpha', thread: null, environment: null, room: null, request: null });
});

test('each history entry records the screen beneath it, for the back swipe to show', async () => {
  const window = domWindow(new Window({ url: 'http://history.test/' }));
  for (const key of ['history', 'location']) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  history.replaceState({ view: 'list' }, '', '/');
  lib.pushNavigation({ view: 'chat', slug: 'alpha', threadId: null });
  assert.equal(lib.viewBelow(history.state), 'list');
  assert.equal(location.search, '?bot=alpha');
  lib.replaceNavigation({ view: 'chat', slug: 'alpha', threadId: 'side-1' });
  assert.equal(lib.viewBelow(history.state), 'list', 'a rewrite keeps what it was opened over');
  lib.pushNavigation({ view: 'room', roomId: 'r1' });
  assert.equal(lib.viewBelow(history.state), 'chat');
  assert.equal(lib.viewBelow({ view: 'chat' }), null, 'an entry from an older build');
  assert.equal(lib.viewBelow({ under: 'nowhere' }), null);
  assert.equal(lib.viewBelow(null), null);
  await window.happyDOM.close();
});
