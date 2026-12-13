import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow } from './support.mts';

// The docked Computer: room checks, follow and pin, the control round trip with focus kept in
// chat, collapse without closing the tab, the phone return path, and the stream's own messages.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'https://dock.test/' }));
for (const key of ['window', 'document', 'navigator', 'location', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame']) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof IntersectionObserver;
const resizes = new Map<Element, () => void>();
globalThis.ResizeObserver = class {
  readonly callback: () => void;
  constructor(callback: () => void) { this.callback = callback; }
  observe(element: Element) { resizes.set(element, this.callback); }
  disconnect() { for (const [el, callback] of resizes) if (callback === this.callback) resizes.delete(el); }
} as unknown as typeof ResizeObserver;
let narrow = false;
globalThis.matchMedia = (() => ({ get matches() { return narrow; }, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const sockets = [];
class Socket {
  static OPEN = 1; readyState = 1; messages = [];
  url: string;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: string }) => void;
  constructor(url: string) { this.url = url; sockets.push(this); }
  send(value) { this.messages.push(JSON.parse(value)); }
  close() { this.readyState = 3; }
  receive(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
}
globalThis.WebSocket = Socket as unknown as typeof WebSocket;
const directory = await mkdtemp(join(tmpdir(), 'bot-computer-dock-'));
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({ configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' }, ssr: { noExternal: true },
  plugins: [{ name: 'computer-dock-test', resolveId: id => id.endsWith('virtual:computer-dock') ? '\0computer-dock' : undefined,
    load: id => id === '\0computer-dock' ? `
export { createElement, Fragment, act } from 'react'; export { createRoot } from 'react-dom/client';
export * from ${JSON.stringify(src + 'lib/computerDock.ts')};
export { ComputerOverlay } from ${JSON.stringify(src + 'components/ComputerOverlay.tsx')};
export { ComputerDock, ComputerReturnButton } from ${JSON.stringify(src + 'components/ComputerDock.tsx')};
export { ComputerScreen } from ${JSON.stringify(src + 'components/Computer.tsx')};
export { useApp } from ${JSON.stringify(src + 'store.ts')};
export { t3 } from ${JSON.stringify(src + 'lib/t3.ts')};` : undefined }],
  build: { ssr: 'virtual:computer-dock', write: false, rollupOptions: { output: { entryFileNames: 'entry.mjs', chunkFileNames: '[name]-[hash].mjs' } } } });
for (const output of bundle.output) { const path = join(directory, output.fileName); await mkdir(dirname(path), { recursive: true }); await writeFile(path, output.type === 'chunk' ? output.code : output.source); }
const api = await import(pathToFileURL(join(directory, 'entry.mjs')).href);
const { createElement: h, act, createRoot, useApp, useComputerDock, t3, ComputerOverlay, ComputerDock, ComputerReturnButton, ComputerScreen } = api;
const flush = () => new Promise(resolve => setImmediate(resolve));
const settle = fn => act(async () => { await fn(); for (let i = 0; i < 4; i++) await flush(); });
const deferred = () => { let resolve: (value?: unknown) => void, reject: (reason?: unknown) => void; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; };
const tab = (tabId, extra = {}) => ({ threadId: 'thread', tabId, runtime: 'server', profileId: 'default', navStatus: { _tag: 'Success', title: `Page ${tabId}`, url: `https://${tabId}.test/` }, ...extra });
const event = (type, revision, snapshot) => ({ type, threadId: 'thread', tabId: snapshot.tabId, revision, serverEpoch: 'server-a', createdAt: '2026-01-01T00:00:00Z', snapshot });
const bot = { slug: 'lab', name: 'Lab Bot', shape: 'circle', color: 'blue', mainThreadId: 'thread' };
const tabParam = socket => new URL(socket.url).searchParams.get('tabId');
const interactiveParam = socket => new URL(socket.url).searchParams.get('interactive');

let root, host, calls, stream, restore: () => void;
function mockT3(initial = [tab('a')]) {
  calls = []; const subscriptions = [];
  const originalCall = t3.call, originalStream = t3.stream;
  t3.call = async (tag, payload) => { calls.push({ tag, payload }); return { sessions: initial, revision: 1, serverEpoch: 'server-a' }; };
  t3.stream = (tag, payload, receive) => { const done = deferred(); const sub = { tag, receive, done: done.promise, cancel() {} }; subscriptions.push(sub); return sub; };
  stream = value => subscriptions.at(-1).receive(value);
  restore = () => { t3.call = originalCall; t3.stream = originalStream; };
}
/** The app's wide layout: a chat with a composer, then the dock, inside `.app-main`. */
function Shell({ width }: { width: number }) {
  const dialog = useApp(s => s.dialog);
  return h('div', null,
    h('main', { className: 'app-main', ref: element => { if (element) element.getBoundingClientRect = () => ({ width, height: 800, left: 0, top: 0, right: width, bottom: 800, x: 0, y: 0 }); } },
      h('section', null, h('textarea', { 'aria-label': 'Message' }), h(ComputerReturnButton, { bot })),
      h(ComputerDock, { bot, threadId: 'thread' })),
    dialog?.kind === 'computer' && h(ComputerOverlay, { slug: dialog.slug }));
}
const button = text => [...host.querySelectorAll('button')].find(element => element.textContent === text || element.getAttribute('aria-label') === text);
const composer = () => host.querySelector('[aria-label="Message"]');
async function openShell(width = 1280) {
  await settle(() => root.render(h(Shell, { width })));
  composer().focus();
  composer().value = 'Half-written draft';
  await settle(() => useApp.setState({ dialog: { kind: 'computer', slug: 'lab' } }));
}

beforeEach(() => {
  sockets.length = 0; narrow = false; localStorage.clear();
  useComputerDock.setState({ slug: null, collapsed: false, expanded: false, width: 480, zoom: 'fit', tabs: {}, opened: {} });
  useApp.setState({ bots: { lab: bot }, selected: 'lab', selectedThreadId: null, threads: {}, page: null, detailsOpen: false, dialog: null, settings: null });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await settle(() => root.unmount()); restore?.(); restore = undefined; document.body.replaceChildren(); });
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });

test('follow, pin, sizes and frame caps are plain decisions', () => {
  const a = api.followTab([tab('a')].map(value => ({ ...value, status: 'Success', url: 'https://a.test/' })), null, null);
  assert.equal(a.tabId, 'a');
  const tabs = (b = 'https://b.test/', title = 'B') => [{ tabId: 'a', status: 'Success', url: 'https://a.test/', title: 'A' }, { tabId: 'b', status: 'Success', url: b, title }];
  const opened = api.followTab(tabs(), a.signatures, 'a');
  assert.equal(opened.tabId, 'b', 'a tab the Bot opens is followed');
  assert.equal(api.followTab(tabs('https://b.test/', 'Renamed'), opened.signatures, 'a').tabId, 'a', 'a title update alone does not move the view');
  assert.equal(api.followTab([tabs()[0], { ...tabs()[0], tabId: 'b', status: 'Loading' }], opened.signatures, 'b').tabId, 'b');
  const navigated = api.followTab([{ ...tabs()[0], url: 'https://a.test/next' }, tabs()[1]], opened.signatures, 'b');
  assert.equal(navigated.tabId, 'a', 'navigating an earlier tab moves the view to it');
  assert.equal(api.followTab([], navigated.signatures, 'a').tabId, null);
  assert.equal(api.dockWidth('9999'), 1200); assert.equal(api.dockWidth(10), 360); assert.equal(api.dockWidth('junk'), 480);
  assert.equal(api.canDock(739), false); assert.equal(api.canDock(740), true);
  assert.equal(api.dockMaxWidth(1000), 620); assert.equal(api.dockMaxWidth(500), 360);
  assert.deepEqual(api.frameCapFor({ width: 500, height: 300 }, { width: 1280, height: 800 }, 'fit', 2), { maxWidth: 1000, maxHeight: 600 });
  assert.deepEqual(api.frameCapFor({ width: 500, height: 300 }, { width: 1280, height: 800 }, 'actual', 2), { maxWidth: 2560, maxHeight: 1600 });
  assert.deepEqual(api.frameCapFor({ width: 4000, height: 3000 }, { width: 1280, height: 800 }, 'fit', 9), { maxWidth: 3840, maxHeight: 2160 });
});

test('opening docks beside chat, keeps the draft and focus in the composer, and only watches', async () => {
  mockT3();
  await openShell();
  assert.equal(useApp.getState().dialog, null, 'no full-screen dialog when the chat has room');
  assert.equal(useComputerDock.getState().slug, 'lab');
  assert.equal(host.querySelector('[role="dialog"]'), null);
  assert.ok(host.querySelector('[role="region"][aria-label="Lab Bot’s computer"]'));
  assert.equal(document.activeElement, composer()); assert.equal(composer().value, 'Half-written draft');
  const watcher = sockets.at(-1);
  assert.equal(interactiveParam(watcher), 'false'); assert.equal(tabParam(watcher), 'a'); assert.deepEqual(watcher.messages, []);
  assert.equal(button('Return to Lab Bot’s computer'), undefined, 'no return icon while the panel is beside the chat');
  // Keys typed in chat never reach the page.
  await settle(() => composer().dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'a', code: 'KeyA' })));
  assert.deepEqual(watcher.messages, []);
  assert.deepEqual(calls.map(call => call.tag), ['preview.list']);
});

test('a narrow main area keeps the full-screen viewer', async () => {
  mockT3();
  await openShell(700);
  assert.deepEqual(useApp.getState().dialog, { kind: 'computer', slug: 'lab' });
  assert.equal(useComputerDock.getState().slug, null);
  assert.ok(host.querySelector('[role="dialog"][aria-modal="true"]'));
});

test('a full-screen viewer keeps a single feed and the same control button when the window widens', async () => {
  mockT3();
  api.dockComputer(bot.slug);
  await openShell(700);
  assert.deepEqual(calls.map(call => call.tag), ['preview.list'], 'no speculative dock request at rail width');
  await settle(() => root.render(h(Shell, { width: 1280 })));
  await settle(() => resizes.get(host.querySelector('.app-main'))?.());
  assert.equal(host.querySelectorAll('.computer-view').length, 1);
  assert.equal(sockets.filter(socket => socket.readyState === 1).length, 1);
  assert.ok(host.querySelector('[role="dialog"]'));
  const take = button('Take control');
  take.focus();
  await settle(() => take.click());
  await settle(() => sockets.at(-1).receive({ type: 'control', controller: 'you', canOperate: true }));
  assert.equal(document.activeElement === button('Hand back'), true);
  await settle(() => button('Hand back').click());
  assert.equal(document.activeElement === take, true);
  await settle(() => button('Back to conversation').click());
  assert.ok(host.querySelector('.computer-dock .computer-view'));
  assert.equal(sockets.filter(socket => socket.readyState === 1).length, 1);
  assert.equal(composer().value, 'Half-written draft');
});

test('opening the same dock again keeps its tab, control and live connections', async () => {
  mockT3();
  await openShell();
  await settle(() => button('Take control').click());
  const socket = sockets.at(-1);
  await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
  const address = host.querySelector('[aria-label="Browser address"]');
  assert.ok(address);
  const opened = sockets.length;
  await settle(() => useApp.setState({ dialog: { kind: 'computer', slug: bot.slug } }));
  assert.equal(useApp.getState().dialog, null);
  assert.equal(sockets.length, opened);
  assert.equal(socket.readyState, 1);
  assert.deepEqual(calls.map(call => call.tag), ['preview.list']);
  assert.ok(host.querySelector('[data-controlling]'));
  assert.equal(host.querySelector('[aria-label="Browser address"]') === address, true);
});

test('losing control returns focus from a removed field without reclaiming control or stealing chat focus', async () => {
  mockT3();
  await openShell();
  await settle(() => button('Take control').click());
  const socket = sockets.at(-1);
  const transfer = (controller: string) => settle(() => socket.receive({ type: 'control', controller, canOperate: true }));
  await transfer('you');
  const buttonBefore = button('Hand back');
  host.querySelector('[aria-label="Browser address"]').focus();
  await transfer('another-viewer');
  assert.equal(host.querySelector('[aria-label="Browser address"]'), null);
  assert.equal(document.activeElement === buttonBefore, true);
  assert.ok(!socket.messages.some(message => message.type === 'takeControl'));
  await transfer('you');
  composer().focus();
  await transfer('another-viewer');
  assert.equal(document.activeElement === composer(), true);
});

test('clicking the divider without dragging keeps a saved width larger than the current space', async () => {
  mockT3();
  api.setComputerWidth(740);
  await openShell(840);
  const divider = host.querySelector('[role="separator"]');
  assert.equal(divider.getAttribute('aria-valuenow'), '460');
  const pointer = (type, x) => divider.dispatchEvent(new window.PointerEvent(type, { bubbles: true, isPrimary: true, button: 0, clientX: x }));
  await settle(() => { pointer('pointerdown', 320); pointer('pointerup', 320); });
  assert.equal(localStorage.getItem('bot.computer.width'), '740');
  await settle(() => { pointer('pointerdown', 320); pointer('pointermove', 360); pointer('pointerup', 360); });
  assert.equal(localStorage.getItem('bot.computer.width'), '420');
});

test('the view follows the Bot’s tabs until pinned, and holds its tab while you are in control', async () => {
  mockT3();
  await openShell();
  await settle(() => stream(event('opened', 2, tab('b'))));
  assert.equal(host.querySelector('select').value, 'b'); assert.equal(tabParam(sockets.at(-1)), 'b');
  assert.match(host.textContent, /Following Lab Bot/);
  // Pin a by choosing it; the Bot moving on doesn't take the view along.
  await settle(() => { const select = host.querySelector('select'); select.value = 'a'; select.dispatchEvent(new window.Event('change', { bubbles: true })); });
  await settle(() => stream(event('navigated', 3, tab('b', { navStatus: { _tag: 'Loading', title: 'Next', url: 'https://b.test/next' } }))));
  assert.equal(host.querySelector('select').value, 'a'); assert.match(host.textContent, /Pinned tab/);
  assert.equal(button('Pin this tab').getAttribute('aria-pressed'), 'true');
  await settle(() => button('Pin this tab').click());
  assert.equal(host.querySelector('select').value, 'b', 'unpinning follows the Bot again');
  // Take control, fill a field, and hand back: the tab and the composer draft survive.
  const take = button('Take control');
  take.focus();
  await settle(() => take.click());
  let socket = sockets.at(-1);
  assert.equal(interactiveParam(socket), 'true');
  await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
  assert.match(host.textContent, /You're in control/);
  assert.ok(host.querySelector('[data-controlling]'));
  assert.equal(host.querySelector('[aria-label="Type on computer"]'), null, 'no touch keyboard panel in the dock with a fine pointer');
  await settle(() => stream(event('opened', 4, tab('c'))));
  assert.equal(host.querySelector('select').value, 'b', 'control holds the tab even when the Bot opens another');
  assert.equal(sockets.at(-1), socket);
  await settle(() => button('Back').click());
  await settle(() => button('Reload').click());
  assert.deepEqual(socket.messages.filter(message => message.type !== 'takeControl'), [{ type: 'history', delta: -1 }, { type: 'reload' }]);
  const handBack = button('Hand back');
  assert.equal(handBack, take, 'one control button, so focus stays on it');
  await settle(() => handBack.click());
  assert.equal(socket.messages.at(-1).type, 'releaseControl');
  assert.equal(interactiveParam(sockets.at(-1)), 'false');
  assert.equal(host.querySelector('select').value, 'c', 'after hand back the view follows the Bot again');
  assert.equal(document.activeElement, button('Take control'));
  assert.equal(composer().value, 'Half-written draft');
  assert.ok(useComputerDock.getState().tabs.thread, 'the shown tab is remembered for the next open');
});

test('back, forward and reload are only offered in control; watching sends nothing', async () => {
  mockT3();
  await openShell();
  assert.equal(button('Back'), undefined); assert.equal(button('Reload'), undefined);
  assert.equal(host.querySelector('[aria-label="Browser address"]'), null);
});

test('the divider resizes from the keyboard, expand widens, and collapse stops the stream without closing the tab', async () => {
  mockT3();
  await openShell(1280);
  const divider = host.querySelector('[role="separator"]');
  assert.equal(divider.getAttribute('aria-valuenow'), '480'); assert.equal(divider.getAttribute('aria-valuemax'), '900');
  await settle(() => divider.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' })));
  assert.equal(host.querySelector('[role="separator"]').getAttribute('aria-valuenow'), '496');
  assert.equal(localStorage.getItem('bot.computer.width'), '496');
  await settle(() => button('Expand panel').click());
  assert.equal(host.querySelector('.computer-dock').style.width, '900px');
  const watcher = sockets.at(-1), count = sockets.length;
  await settle(() => button('Hide panel').click());
  assert.equal(watcher.readyState, 3); assert.equal(sockets.length, count);
  assert.ok(host.querySelector('.computer-dock-rail'));
  assert.ok(!calls.some(call => call.tag === 'preview.close'), 'the browser tab stays open');
  assert.equal(document.activeElement === composer() || document.activeElement === document.body || host.contains(document.activeElement), true);
  await settle(() => button('Show Lab Bot’s computer').click());
  assert.equal(interactiveParam(sockets.at(-1)), 'false'); assert.equal(sockets.length, count + 1);
  await settle(() => button('Close panel').click());
  assert.equal(host.querySelector('.computer-dock, .computer-dock-rail'), null);
  assert.equal(useComputerDock.getState().opened.lab, undefined);
});

test('on a phone, closing the viewer leaves a quiet way back to the same tab and chat', async () => {
  mockT3([tab('a'), tab('b')]);
  narrow = true;
  await openShell();
  assert.ok(host.querySelector('[role="dialog"]'));
  await settle(() => { const select = host.querySelector('select'); select.value = 'a'; select.dispatchEvent(new window.Event('change', { bubbles: true })); });
  await settle(() => button('Back to conversation').click());
  assert.equal(host.querySelector('[role="dialog"]'), null);
  assert.equal(composer().value, 'Half-written draft', 'the chat stayed mounted underneath');
  const back = button('Return to Lab Bot’s computer'); assert.ok(back);
  await settle(() => back.click());
  assert.equal(host.querySelector('select').value, 'a', 'the pinned tab comes back with the viewer');
});

test('a dropped feed reconnects while watching, keeps the last frame, and stops when the page is hidden', async () => {
  const screen = document.createElement('div'); document.body.append(screen); const screenRoot = createRoot(screen);
  try {
    await settle(() => screenRoot.render(h(ComputerScreen, { threadId: 'thread', tabId: 'a', interactive: false })));
    let socket = sockets.at(-1);
    socket.onopen?.();
    await settle(() => socket.receive({ type: 'frameCapSupported' }));
    await settle(() => socket.onclose({ code: 1006 }));
    assert.match(screen.textContent, /Reconnecting/);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 650)); await flush(); });
    assert.notEqual(sockets.at(-1), socket, 'a new watcher after the backoff');
    socket = sockets.at(-1);
    // Denied connections are not retried.
    socket.onopen?.();
    await settle(() => socket.onclose({ code: 4403 }));
    assert.match(screen.textContent, /cannot watch or control/);
    await settle(() => [...screen.querySelectorAll('button')].find(element => element.textContent === 'Reconnect browser').click());
    socket = sockets.at(-1);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    const count = sockets.length;
    await settle(() => document.dispatchEvent(new window.Event('visibilitychange')));
    assert.equal(socket.readyState, 3, 'nothing streams to a hidden page'); assert.equal(sockets.length, count);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    await settle(() => document.dispatchEvent(new window.Event('visibilitychange')));
    assert.equal(sockets.length, count + 1);
  } finally { await settle(() => screenRoot.unmount()); Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); }
});

test('control pauses frames while hidden instead of dropping control, and frame caps wait for T3 support', async () => {
  const screen = document.createElement('div'); document.body.append(screen); const screenRoot = createRoot(screen);
  try {
    await settle(() => screenRoot.render(h(ComputerScreen, { threadId: 'thread', tabId: 'a', interactive: true })));
    const socket = sockets.at(-1);
    const box = screen.querySelector('img').parentElement;
    box.getBoundingClientRect = () => ({ width: 640, height: 400, left: 0, top: 0, right: 640, bottom: 400, x: 0, y: 0, toJSON: () => ({}) });
    await settle(() => socket.receive({ type: 'control', controller: 'you', canOperate: true }));
    await settle(() => socket.receive({ type: 'viewport', width: 1280, height: 800 }));
    assert.equal(socket.messages.filter(message => message.type === 'frameCap').length, 0, 'no frameCap before T3 offers it');
    await settle(() => socket.receive({ type: 'frameCapSupported' }));
    const caps = socket.messages.filter(message => message.type === 'frameCap');
    assert.equal(caps.length, 1); assert.equal(caps[0].maxWidth, Math.round(640 * Math.max(1, window.devicePixelRatio || 1)));
    const initial = box.getBoundingClientRect();
    box.getBoundingClientRect = () => ({ ...initial, width: 360, right: 360 });
    await settle(async () => { resizes.get(box)(); await new Promise(resolve => setTimeout(resolve, 180)); });
    const smaller = socket.messages.at(-1);
    assert.equal(smaller.maxWidth, Math.round(360 * Math.max(1, window.devicePixelRatio || 1)));
    assert.equal(smaller.maxHeight, caps[0].maxHeight);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    await settle(() => document.dispatchEvent(new window.Event('visibilitychange')));
    assert.equal(socket.readyState, 1); assert.deepEqual(socket.messages.at(-1), { type: 'pause' });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    await settle(() => document.dispatchEvent(new window.Event('visibilitychange')));
    assert.deepEqual(socket.messages.at(-1), { type: 'resume' });
    // Control lost to a dropped connection is not reclaimed on its own.
    const count = sockets.length;
    socket.onopen?.();
    await settle(() => socket.onclose({ code: 1006 }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 650)); await flush(); });
    assert.equal(sockets.length, count);
  } finally { await settle(() => screenRoot.unmount()); Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); }
});
