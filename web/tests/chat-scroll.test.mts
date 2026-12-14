import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, afterEach, beforeEach, test } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';
import { fileURLToPath } from "node:url";

// Real React lifecycle with controlled scroll metrics. Browser geometry and
// native scrolling still require the real fixture comparison.
const window = domWindow(new Window({ url: 'http://chat-scroll.test', width: 390, height: 844 }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'localStorage', 'location', 'requestAnimationFrame', 'cancelAnimationFrame', 'IntersectionObserver']) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
class FakeResizeObserver {
  callback: (entries: ResizeObserverEntry[]) => void; targets = new Set<Element>();
  constructor(callback: (entries: ResizeObserverEntry[]) => void) { this.callback = callback; }
  observe(target: Element) { this.targets.add(target); observers.add(this); }
  disconnect() { observers.delete(this); }
}
const observers = new Set<FakeResizeObserver>();
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
let height = 1000;
let viewportHeight = 300;
const tops = new WeakMap();
Object.defineProperties(window.HTMLElement.prototype, {
  scrollHeight: { configurable: true, get() { return this.classList.contains('chat-scroller') ? height : 0; } },
  clientHeight: { configurable: true, get() { return this.classList.contains('chat-scroller') ? viewportHeight : 0; } },
  scrollTop: {
    configurable: true, get() { return tops.get(this) ?? 0; },
    set(value) { tops.set(this, this.classList.contains('chat-scroller') ? Math.max(0, Math.min(value, height - viewportHeight)) : value); },
  },
});
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"development"' },
  plugins: [{
    name: 'chat-scroll-test', enforce: 'pre', resolveId: (id) => id.endsWith('virtual:chat-scroll') ? '\0chat-scroll' : undefined,
    load: (id) => id === '\0chat-scroll' ? `
      export { Chat } from ${JSON.stringify(src + 'components/Chat.tsx')};
      export { useApp } from ${JSON.stringify(src + 'store.ts')};
      export { t3 } from ${JSON.stringify(src + 'lib/t3.ts')};
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';` : undefined,
    // Counters: Markdown parses and the characters they read, and row renders (every message row draws its time).
    transform: (code, id) => id.replaceAll('\\', '/').endsWith('/components/RichMarkdown.tsx') ? code.replace(/export function RichMarkdown\([\s\S]*?\)\s*\{/, '$& globalThis.markdownParses = (globalThis.markdownParses ?? 0) + 1; globalThis.markdownChars = (globalThis.markdownChars ?? 0) + children.length;')
      : (id.replaceAll('\\', '/').endsWith('/components/ChatRows.tsx') || id.replaceAll('\\', '/').endsWith('/components/Cards.tsx')) ? code.replace('export function MessageTime({ at, align = "start", className }: { at: string; align?: "start" | "end"; className?: string }) {', '$& globalThis.rowRenders = (globalThis.rowRenders ?? 0) + 1;') : undefined,
  }], ssr: { noExternal: true }, build: { ssr: 'virtual:chat-scroll', write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const entry = entryChunk(bundle);
assert.ok(entry);
const directory = await mkdtemp(join(tmpdir(), 'bot-chat-scroll-'));
const filename = join(directory, 'components.mjs'); await writeFile(filename, entry.code);
const { Chat, useApp, t3, createElement: h, act, createRoot } = await import(pathToFileURL(filename).href);
let host, root, alpha, beta, childId, data, counter = 0;
const message = (id, ordinal = 1) => ({ id, ordinal, type: 'assistant_message', text: '```js\nconst example = "wide";\n```\n\n| A | B |\n| --- | --- |\n| x | y |', status: 'completed', updatedAt: '2026-01-01T00:00:00Z' });
const projection = (id) => ({ loaded: true, items: { [id]: message(id) }, requests: {}, runs: {} });
beforeEach(() => {
  const suffix = ++counter;
  alpha = { slug: 'alpha', name: 'Alpha', mainThreadId: `alpha-${suffix}`, workspaceRoot: '/generic/alpha', color: 'teal', shape: 'sphere', projectId: 'project-alpha' };
  beta = { ...alpha, slug: 'beta', name: 'Beta', mainThreadId: `beta-${suffix}` };
  childId = `child-${suffix}`;
  data = { [alpha.mainThreadId]: projection(`parent-${suffix}`), [beta.mainThreadId]: projection(`beta-${suffix}`), [childId]: projection(`child-${suffix}`) };
  t3.stream = () => ({ cancel() {}, done: Promise.resolve() });
  t3.call = async () => ({ entries: [], threads: [], sessions: [] });
  globalThis.fetch = async () => { throw new Error('Unexpected HTTP'); };
  useApp.setState({ bots: { alpha, beta }, historicalBots: {}, threads: {}, threadData: data, tasks: [], providers: [], projects: {}, selected: 'alpha', selectedThreadId: null, exchangeBotSlug: null, detailsOpen: false, vault: [], settings: { userName: '', sections: [], theme: 'system' } });
  localStorage.clear(); height = 1000; viewportHeight = 300;
  host = document.createElement('main'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); assert.equal(observers.size, 0, 'resize observers released'); });
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });
const render = async (bot = alpha, threadId = bot.mainThreadId, keyed = false) => act(async () => root.render(h(Chat, { key: keyed ? bot.slug : 'chat', bot, threadId })));
const scroller = () => host.querySelector('.chat-scroller');
const position = () => [scroller().scrollTop, host.querySelector('pre').scrollLeft, host.querySelector('.md-table-scroll').scrollLeft];
async function scroll(target, top, left = target.scrollLeft) { await act(async () => { target.scrollTop = top; target.scrollLeft = left; target.dispatchEvent(new window.Event('scroll')); }); }
async function readAt(top, code = 110, table = 70) { await scroll(scroller(), top); await scroll(host.querySelector('pre'), 0, code); await scroll(host.querySelector('.md-table-scroll'), 0, table); }

test('the conversation title toggles Details and its actions menu retains computer and sharing', async () => {
  await render();
  const title = host.querySelector('.chat-title')!;
  assert.equal(title.getAttribute('aria-expanded'), 'false');
  await act(async () => title.click());
  assert.equal(useApp.getState().detailsOpen, true);
  assert.equal(title.getAttribute('aria-expanded'), 'true');
  await act(async () => title.click());
  assert.equal(useApp.getState().detailsOpen, false);
  await act(async () => host.querySelector('[aria-label="Conversation actions"]')!.click());
  const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  for (const action of ['Open computer', 'Copy Bot link', 'Create a copy', 'Share as Template']) {
    assert.ok(items.some(item => item.textContent.trim() === action), action);
  }
  await act(async () => items.find(item => item.textContent.trim() === 'Open computer')!.click());
  assert.deepEqual(useApp.getState().dialog, { kind: 'computer', slug: alpha.slug });
  await act(async () => useApp.setState({ dialog: null }));
});

test('a browser screenshot opens the live Computer without losing the original image or chat position', async () => {
  const id = alpha.mainThreadId;
  const item = { ...message('screen', 2), type: 'dynamic_tool', toolName: 'preview_screenshot', outputImages: [{ type: 'image' }] };
  data[id].items.screen = item;
  const original = t3.call;
  t3.call = async (method, ...rest) => method === 'assets.createUrl' ? { relativeUrl: '/images/screen.jpg' } : original(method, ...rest);
  useApp.setState({dialog: null, threadData: data});
  await render();
  await readAt(270);
  const before = position();
  const liveButton = () => [...host.querySelectorAll('button')].find(button => button.textContent.trim() === 'Open computer');
  assert.ok(host.querySelector('img[src$="/images/screen.jpg"]'));
  assert.ok(liveButton());
  await act(async () => liveButton().click());
  assert.deepEqual(useApp.getState().dialog, { kind: 'computer', slug: alpha.slug });
  await act(async () => useApp.setState({dialog: null}));
  assert.deepEqual(position(), before);
  await act(async () => useApp.setState({ threadData: { ...data, [id]: { ...data[id], stale: true } } }));
  assert.ok(!liveButton(), 'a saved copy cannot open a live page');
  assert.ok(host.querySelector('img[src$="/images/screen.jpg"]'));
});

test('opening a large child bounds rendered history and earlier messages remain reachable', async () => {
  const items = Object.fromEntries(Array.from({ length: 750 }, (_, index) => {
    const value = { ...message(`history-${index}`, index), text: `Message ${index}` };
    return [value.id, value];
  }));
  await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items, runs: {}, requests: {} } } }));
  await render(alpha, childId);
  assert.ok(host.querySelectorAll('[data-chat-entry]').length <= 20, 'opening does not mount and parse the entire transcript');
  assert.match(host.textContent, /Message 749/);
  assert.doesNotMatch(host.textContent, /Message 0\b/);
  const earlier = () => [...host.querySelectorAll('button')].find(button => button.textContent.includes('Load earlier'));
  assert.ok(earlier());
  await scroll(scroller(), 40);
  await act(async () => { earlier().click(); height += 500; });
  assert.equal(scroller().scrollTop, 540, 'prepending preserves the reading position');
  assert.ok(host.querySelectorAll('[data-chat-entry]').length <= 40);
  const count = host.querySelectorAll('[data-chat-entry]').length;
  await render(beta); await render(alpha, childId);
  assert.equal(host.querySelectorAll('[data-chat-entry]').length, count, 'return preserves expanded history');
  while (earlier()) await act(async () => earlier().click());
  assert.equal(host.querySelector('[data-chat-entry="history-0"] [data-message-body]')?.textContent, 'Message 0');
  assert.match(host.textContent, /Message 749/);
});

test('an entry that arrives between messages leaves a reader above it where they were', async () => {
  const items = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`mid-${index}`, { ...message(`mid-${index}`, index * 2), text: `Message ${index}` }]));
  await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items, runs: {}, requests: {} } } }));
  await render(alpha, childId);
  await scroll(scroller(), 40);
  const inserted = { ...message('mid-between', 9), text: 'Between' };
  await act(async () => { useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items: { ...items, [inserted.id]: inserted }, runs: {}, requests: {} } } }); height += 200; });
  assert.ok(host.querySelector('[data-chat-entry="mid-between"]'));
  assert.equal(scroller().scrollTop, 40);
});

test('an earlier message from the same day keeps the reader in place though the day divider changes', async () => {
  const day = (id, ordinal, at) => [id, { ...message(id, ordinal), text: id, createdAt: at, startedAt: at, updatedAt: at }];
  const first = Array.from({ length: 6 }, (_, index) => day(`day1-${index}`, index, '2026-01-01T12:00:00Z'));
  const second = Array.from({ length: 19 }, (_, index) => day(`day2-${index}`, 20 + index, '2026-01-03T12:00:00Z'));
  const items = Object.fromEntries([...first, ...second]);
  await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items, runs: {}, requests: {} } } }));
  await render(alpha, childId);
  assert.equal(host.querySelector('[data-chat-entry]')?.getAttribute('data-chat-entry'), 'date-day2-0', 'the day divider is the first entry shown');
  await scroll(scroller(), 40);
  const [id, earlier] = day('day2-earlier', 10, '2026-01-03T12:00:00Z');
  await act(async () => { useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items: { ...items, [id]: earlier }, runs: {}, requests: {} } } }); height += 100; });
  assert.equal(host.querySelector('[data-chat-entry]')?.getAttribute('data-chat-entry'), 'date-day2-earlier');
  assert.equal(scroller().scrollTop, 140);
});

test('scrolling up loads earlier messages until one load fails, and the button tries again', async (t) => {
  const seen = new Set<() => void>();
  const install = (value: unknown) => Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, value });
  const original = globalThis.IntersectionObserver;
  t.after(() => install(original));
  install(class {
    notify: () => void;
    constructor(callback: IntersectionObserverCallback) { this.notify = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
    observe() { seen.add(this.notify); } unobserve() {} disconnect() { seen.delete(this.notify); }
  });
  const reachTop = () => act(async () => { for (const notify of [...seen]) notify(); });
  const rows = (from, to) => Array.from({ length: to - from }, (_, index) => ({ ...message(`row-${from + index}`, from + index), text: `Message ${from + index}` }));
  await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items: Object.fromEntries(rows(100, 130).map((row) => [row.id, row])), runs: {}, requests: {}, hasMoreHistory: true, historyCursor: 'page-1' } } }));
  const requests = [];
  let failing = true;
  globalThis.fetch = async (url) => {
    if (!String(url).includes('/history')) throw new Error('Unexpected HTTP');
    requests.push(url);
    if (failing) throw new Error('Unreachable');
    return new Response(JSON.stringify({ items: rows(90, 100).map((item) => ({ item })), hasMoreHistory: false }));
  };
  const count = () => host.querySelectorAll('[data-chat-entry]').length;
  await render(alpha, childId);
  await reachTop();
  assert.equal(count(), 20, 'a chat at its latest message loads nothing by itself');
  await scroll(scroller(), 40);
  await reachTop();
  assert.ok(count() > 20, 'mounted from what is already here');
  assert.equal(requests.length, 0);
  await reachTop(); await reachTop(); await reachTop();
  assert.equal(requests.length, 1, 'a failed load is not repeated by scrolling');
  failing = false;
  await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent.includes('Load earlier')).click());
  await reachTop();
  assert.equal(requests.length, 2);
  assert.match(host.textContent, /Message 90/);
});

test('earlier messages that arrive after switching chats leave the new chat at its latest message', async () => {
  const rows = (from, to) => Object.fromEntries(Array.from({ length: to - from }, (_, index) => [`row-${from + index}`, message(`row-${from + index}`, from + index)]));
  const long = { ...projection(alpha.mainThreadId), items: rows(0, 30) };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: long, [childId]: { ...long, items: rows(100, 110), hasMoreHistory: true, historyCursor: 'page-1' } } }));
  let answer;
  globalThis.fetch = (url) => new Promise<Response>((resolve) => { if (String(url).includes('/history')) answer = resolve; });
  await render(alpha, childId);
  await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent.includes('Load earlier')).click());
  await render(alpha);
  await act(async () => { answer(new Response(JSON.stringify({ items: Object.values(rows(90, 100)).map((item) => ({ item })), hasMoreHistory: false }))); await new Promise((resolve) => setTimeout(resolve)); });
  assert.equal(host.querySelectorAll('[data-chat-entry]').length, 20);
});

test('a long chat shows the day of its latest messages before earlier ones are loaded', async () => {
  const items = Object.fromEntries(Array.from({ length: 30 }, (_, index) => {
    const value = { ...message(`day-${index}`, index), text: `Message ${index}` };
    return [value.id, value];
  }));
  await act(async () => useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items, runs: {}, requests: {} } } }));
  await render(alpha, childId);
  assert.doesNotMatch(host.textContent, /Message 0\b/, 'the day\'s first message is not mounted');
  const dividers = [...host.querySelectorAll('time')].filter((time) => !time.closest('[data-chat-entry]'));
  assert.deepEqual(dividers.map((time) => time.dateTime), ['2026-01-01T00:00:00Z']);
});

test('reactions on your message sit above its time instead of over it', async () => {
  const sent = { id: 'sent', ordinal: 2, type: 'user_message', messageId: 'sent', text: 'Hello', status: 'completed', startedAt: '2026-01-01T09:30:00Z', updatedAt: '2026-01-01T09:30:00Z' };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { loaded: true, items: { sent }, runs: {}, requests: {} } }, threadMeta: { [alpha.mainThreadId]: { reactions: { sent: ['👍'] }, voiceCalls: [] } } }));
  await render();
  const entry = host.querySelector('[data-chat-entry="sent"]');
  const reactions = entry.querySelector('.chat-reactions'), time = entry.querySelector('time[datetime="2026-01-01T09:30:00Z"]');
  assert.ok(reactions && time);
  // Chips pull up over whatever is above them, so the time has to come after them.
  assert.ok(reactions.compareDocumentPosition(time) & window.Node.DOCUMENT_POSITION_FOLLOWING);
});

test('unchanged messages are not reparsed on shell events or identical Bot polling', async () => {
  globalThis.markdownParses = 0;
  await render();
  const parsed = globalThis.markdownParses;
  assert.ok(parsed > 0, 'observing the real Markdown renderer');
  await act(async () => useApp.setState({ threads: { other: { id: 'other' } }, bots: { alpha: { ...alpha }, beta: { ...beta } } }));
  assert.equal(globalThis.markdownParses, parsed);
  await act(async () => useApp.setState({ bots: { alpha: { ...alpha, name: 'Renamed' }, beta } }));
  assert.ok(globalThis.markdownParses > parsed, 'changed mention names invalidate Markdown');
});

for (const keyed of [false, true]) test(`return to a Bot restores transcript and code/table positions (${keyed ? 'remount' : 'reuse'})`, async () => {
  await render(alpha, alpha.mainThreadId, keyed); await readAt(40);
  await render(beta, beta.mainThreadId, keyed); await readAt(90, 25, 15);
  await render(alpha, alpha.mainThreadId, keyed);
  assert.deepEqual(position(), [40, 110, 70]);
  await render(beta, beta.mainThreadId, keyed); assert.deepEqual(position(), [90, 25, 15]);
});

test('parent and child retain independent scroll positions in the same Chat', async () => {
  await render(); const original = scroller(); await readAt(40);
  await render(alpha, childId); assert.equal(scroller(), original); await readAt(250, 55, 35);
  await render(); assert.deepEqual(position(), [40, 110, 70]);
  await render(alpha, childId); assert.deepEqual(position(), [250, 55, 35]);
});

test('return waits for the transcript and does not overwrite saved positions with loading scroll events', async () => {
  await render(); await readAt(400); await render(beta);
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { loaded: false, items: {}, runs: {}, requests: {} } } }));
  await render(); await scroll(scroller(), 0);
  await act(async () => useApp.setState({ threadData: data }));
  assert.deepEqual(position(), [400, 110, 70]);
});

test('new content follows the bottom only while the reader is following latest', async () => {
  await render(); assert.equal(scroller().scrollTop, 700);
  await readAt(40);
  height = 1200;
  const next = { ...data[alpha.mainThreadId], items: { ...data[alpha.mainThreadId].items, extra: message('extra', 2) } };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: next } }));
  assert.equal(scroller().scrollTop, 40);
  assert.ok(host.querySelector('[aria-label="Scroll to latest"]'));
  await scroll(scroller(), 900);
  height = 1400;
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { ...next, items: { ...next.items, last: message('last', 3) } } } }));
  assert.equal(scroller().scrollTop, 1100);
});

test('delayed content restores a clamped position without mistaking programmatic scroll for reader input', async () => {
  await render(); await readAt(400); await render(beta);
  height = 320; await render(); assert.equal(scroller().scrollTop, 20);
  await act(async () => scroller().dispatchEvent(new window.Event('scroll')));
  height = 1000;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.deepEqual(position(), [400, 110, 70]);
  await scroll(scroller(), 8);
  height = 1200;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.equal(scroller().scrollTop, 8, 'later content does not undo the reader scroll');
});

test('a genuine near-bottom reading offset survives return and new content', async () => {
  await render(); await readAt(660); await render(beta); await render();
  assert.deepEqual(position(), [660, 110, 70]);
  height = 1200;
  const next = { ...data[alpha.mainThreadId], items: { ...data[alpha.mainThreadId].items, extra: message('extra', 2) } };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: next } }));
  assert.equal(scroller().scrollTop, 660);
});

test('viewport-only height changes keep bottom followers at latest and leave readers in place', async () => {
  await render(); assert.equal(scroller().scrollTop, 700);
  const resizeViewport = async (height) => act(async () => {
    viewportHeight = height;
    // A viewport resize does not resize the intrinsic transcript contents.
    for (const observer of observers) if (observer.targets.has(scroller())) observer.callback([]);
  });
  await resizeViewport(200); assert.equal(scroller().scrollTop, 800);
  await readAt(40); await resizeViewport(100); assert.equal(scroller().scrollTop, 40);
});

test('a layout clamp before ResizeObserver delivery cannot replace the saved reading position', async () => {
  await render(); await readAt(660); await render(beta); await render();
  height = 900;
  await scroll(scroller(), 660); // Browser clamps to600 before notifying resize.
  height = 1000;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.deepEqual(position(), [660, 110, 70]);
});

test('explicit wheel input cancels pending restoration even during a layout change', async () => {
  await render(); await readAt(660); await render(beta); await render();
  height = 900;
  await act(async () => scroller().dispatchEvent(new window.Event('wheel', { bubbles: true })));
  await scroll(scroller(), 500);
  height = 1000;
  await act(async () => { for (const observer of observers) observer.callback([]); });
  assert.equal(scroller().scrollTop, 500);
});

test('focusing the chat after changing time zone updates labels and their day groups together', async () => {
  const previousZone = process.env.TZ;
  const early = { ...message('early', 1), updatedAt: '2026-01-01T05:00:00Z' };
  const late = { ...message('late', 2), updatedAt: '2026-01-01T09:00:00Z' };
  const dayDividers = () => [...host.querySelectorAll('div > time')].map((time) => time.dateTime);
  const earlyTime = () => host.querySelector('[data-chat-entry="early"] button > time');
  const expected = () => new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }).format(new Date(early.updatedAt));
  try {
    process.env.TZ = 'Europe/Madrid';
    await act(async () => useApp.setState({
      threadData: { ...data, [alpha.mainThreadId]: { loaded: true, items: { early, late }, runs: {}, requests: {} } },
    }));
    await render();
    assert.deepEqual(dayDividers(), [early.updatedAt]);
    assert.equal(earlyTime().textContent, expected());

    process.env.TZ = 'America/Los_Angeles';
    await act(async () => window.dispatchEvent(new window.Event('focus')));
    assert.deepEqual(dayDividers(), [early.updatedAt, late.updatedAt]);
    assert.equal(earlyTime().textContent, expected());
  } finally {
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
});

test('jump to a quoted message reveals its exact hidden origin and moves focus', async () => {
  const origin = { threadId: childId, itemId: 'target-0', replyPart: true };
  const items = Object.fromEntries(Array.from({ length: 30 }, (_, index) => {
    const value = { ...message(`target-${index}`, index), text: 'Repeated text' };
    return [value.id, value];
  }));
  items.answer = { ...message('answer', 40), type: 'user_message', text: `<reply-context data-origin="${encodeURIComponent(JSON.stringify(origin))}">\nRepeated text\n</reply-context>\n\nAnswer` };
  useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items, runs: {}, requests: {} } } });
  const seen = [];
  const previous = window.HTMLElement.prototype.scrollIntoView;
  window.HTMLElement.prototype.scrollIntoView = function () { seen.push(this.dataset.chatEntry); };
  try {
    await render(alpha, childId);
    assert.equal(Boolean(host.querySelector('[data-chat-entry="target-0"]')), false);
    const jump = host.querySelector('[aria-description="Jump to quoted message"]');
    assert.ok(jump);
    await act(async () => { jump.click(); await Promise.resolve(); });
    assert.deepEqual(seen, ['target-0']);
    assert.equal(document.activeElement?.getAttribute('data-chat-entry'), 'target-0');
    assert.match(host.textContent, /Original message reached/);
  } finally { window.HTMLElement.prototype.scrollIntoView = previous; }
});

test('a jump result clears itself so the next identical result is announced again', async () => {
  const answer = { ...message('answer', 60), type: 'user_message', text: `<reply-context data-origin="${encodeURIComponent(JSON.stringify({ threadId: childId, itemId: 'deleted', replyPart: true }))}">\nGone words\n</reply-context>\n\nAnswer` };
  useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items: { answer }, runs: {}, requests: {}, hasMoreHistory: false } } });
  await render(alpha, childId);
  const chip = host.querySelector('[aria-description="Jump to quoted message"]');
  assert.ok(chip);
  await act(async () => { chip.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  assert.match(host.textContent, /Original message unavailable/);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1100)); });
  assert.doesNotMatch(host.textContent, /Original message unavailable/, 'the settled status clears for the next jump');
  await act(async () => { chip.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  assert.match(host.textContent, /Original message unavailable/, 'the repeated result is announced again');
});

test('jump loads older pages by identity and announces an unavailable origin', async () => {
  const quote = (itemId) => `<reply-context data-origin="${encodeURIComponent(JSON.stringify({ threadId: childId, itemId, replyPart: true }))}">\nSame words\n</reply-context>\n\nAnswer`;
  const answer = { ...message('answer', 50), type: 'user_message', text: quote('older-target') };
  const missing = { ...message('missing-answer', 51), type: 'user_message', text: quote('deleted') };
  useApp.setState({ threadData: { ...data, [childId]: { loaded: true, items: { answer, 'missing-answer': missing }, runs: {}, requests: {}, hasMoreHistory: true, historyCursor: 'older' } } });
  let requests = 0;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/history/); requests++;
    return new Response(JSON.stringify({ items: [{ item: { ...message('older-target', 1), text: 'Same words' } }], hasMoreHistory: false }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const previous = window.HTMLElement.prototype.scrollIntoView;
  window.HTMLElement.prototype.scrollIntoView = function () {};
  try {
    await render(alpha, childId);
    const buttons = [...host.querySelectorAll('[aria-description="Jump to quoted message"]')];
    assert.equal(buttons.length, 2);
    await act(async () => { buttons[0].click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert.equal(requests, 1);
    assert.equal(document.activeElement?.getAttribute('data-chat-entry'), 'older-target');
    await act(async () => { buttons[1].click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert.match(host.textContent, /Original message unavailable/);
  } finally { window.HTMLElement.prototype.scrollIntoView = previous; }
});

test('streaming the last message re-renders only its row and re-parses only its live block', async () => {
  const older = Array.from({ length: 6 }, (_, index) => ({ ...message(`older-${index}`, index + 1), text: `Message ${index}\n\n- one\n- two\n\n\`\`\`ts\nconst n = ${index};\n\`\`\`` }));
  const finished = Array.from({ length: 12 }, (_, index) => `Paragraph ${index} with **bold** and a [link](https://example.com/${index}).`).join('\n\n') + '\n\n```js\nconst done = true;\n```';
  const live = (tail: string) => ({ id: 'live', ordinal: 10, type: 'assistant_message', text: `${finished}\n\n${tail}`, status: 'inProgress', streaming: true, updatedAt: '2026-01-01T00:00:00Z' });
  const items = Object.fromEntries(older.map((item) => [item.id, item]));
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { loaded: true, items: { ...items, live: live('Writ') }, runs: {}, requests: {} } } }));
  globalThis.markdownParses = 0;
  await render();
  assert.equal(host.querySelectorAll('[data-chat-entry="live"] .md p').length, 13, 'finished paragraphs and the live one');
  for (const tail of ['Writing', 'Writing more', 'Writing more text']) {
    const [parses, chars, rows] = [globalThis.markdownParses, globalThis.markdownChars, globalThis.rowRenders ?? 0];
    await act(async () => useApp.setState((s) => ({ threadData: { ...s.threadData, [alpha.mainThreadId]: { ...s.threadData[alpha.mainThreadId], items: { ...s.threadData[alpha.mainThreadId].items, live: live(tail) } } } })));
    assert.equal(globalThis.markdownParses - parses, 1, 'one token parses one block');
    assert.equal(globalThis.markdownChars - chars, tail.length, 'only the live block is read again, not the finished ones');
    assert.equal((globalThis.rowRenders ?? 0) - rows, 1, `only the streaming row re-renders, not the ${older.length} before it`);
  }
  assert.equal(host.querySelector('[data-chat-entry="live"] .md').lastElementChild.textContent, 'Writing more text');
  // Once finished, the message is one Markdown document again, with the same result.
  const streamed = host.querySelector('[data-chat-entry="live"] .md').innerHTML.replace(/>\s+</g, '><');
  await act(async () => useApp.setState((s) => ({ threadData: { ...s.threadData, [alpha.mainThreadId]: { ...s.threadData[alpha.mainThreadId], items: { ...s.threadData[alpha.mainThreadId].items, live: { ...live('Writing more text'), status: 'completed', streaming: false } } } } })));
  assert.equal(host.querySelector('[data-chat-entry="live"] .md').innerHTML.replace(/>\s+</g, '><'), streamed);
});

test('the activity line says the live step, with no timer and without re-rendering the transcript', async () => {
  const run = { id: 'run-1', ordinal: 1, status: 'running', requestedAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z' };
  const step = (id, ordinal, fields) => ({ id, ordinal, runId: run.id, status: 'running', updatedAt: '2026-01-01T00:00:00Z', ...fields });
  const items = { ...data[alpha.mainThreadId].items, search: step('search', 2, { type: 'web_search' }) };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { ...data[alpha.mainThreadId], items, runs: { [run.id]: run } } } }));
  const intervals = [];
  const setInterval = window.setInterval;
  window.setInterval = ((callback: () => void, ms: number) => { intervals.push({ callback, ms }); return 0; }) as unknown as typeof window.setInterval;
  try {
    await render();
    const label = () => host.querySelector('.chat-activity-label')?.textContent;
    assert.equal(label(), 'Searching the web');
    assert.equal(intervals.filter((interval) => interval.ms < 10_000).length, 0, 'no phrase rotates on a timer');
    globalThis.rowRenders = 0;
    const next = { ...items, search: { ...items.search, status: 'completed' }, command: step('command', 3, { type: 'command_execution', title: 'rm -rf /tmp/private-token' }) };
    await act(async () => useApp.setState((s) => ({ threadData: { ...s.threadData, [alpha.mainThreadId]: { ...s.threadData[alpha.mainThreadId], items: next } } })));
    assert.equal(label(), 'Running a command', 'the line follows the live step');
    assert.doesNotMatch(host.querySelector('.chat-activity').textContent, /private-token/, 'raw tool data stays out of the line');
    assert.equal(globalThis.rowRenders, 0, 'no message row re-rendered');
  } finally {
    window.setInterval = setInterval;
  }
});

test('the activity details open on demand and close with Escape', async () => {
  const run = { id: 'run-1', ordinal: 1, status: 'running', requestedAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z' };
  const items = {
    ...data[alpha.mainThreadId].items,
    edit: { id: 'edit', ordinal: 2, runId: run.id, type: 'file_change', fileName: '/generic/alpha/notes/plan.md', status: 'completed', updatedAt: '2026-01-01T00:00:00Z' },
    search: { id: 'search', ordinal: 3, runId: run.id, type: 'web_search', status: 'running', updatedAt: '2026-01-01T00:00:00Z' },
  };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { ...data[alpha.mainThreadId], items, runs: { [run.id]: run } } } }));
  await render();
  const toggle = host.querySelector('.chat-activity-toggle');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(host.querySelector('.chat-activity-details'), null, 'details stay closed until asked for');
  await act(async () => toggle.click());
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  const details = document.getElementById(toggle.getAttribute('aria-controls'));
  assert.ok(details, 'the toggle controls the details');
  assert.match(details.textContent, /Recent steps/);
  assert.match(details.textContent, /Editing files/);
  assert.match(details.textContent, /plan\.md/);
  assert.match(details.textContent, /Searching the web, In progress/);
  assert.match(details.textContent, /Running for \d+:\d{2}/);
  await act(async () => details.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, toggle, 'focus returns to the toggle');
});

test('the activity line moves to waiting for you, and a saved copy never claims progress', async () => {
  const run = { id: 'run-1', ordinal: 1, status: 'waiting', requestedAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z' };
  const shell = { id: alpha.mainThreadId, title: 'Alpha', status: 'waiting', activeRunId: run.id, latestRunId: run.id, pendingRuntimeRequest: { id: 'approval-1', kind: 'approval', blocking: true }, lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: alpha.mainThreadId }, archivedAt: null, lastVisitedAt: null, latestVisibleMessage: null, latestUserMessageAt: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
  await act(async () => useApp.setState({ threads: { [alpha.mainThreadId]: shell }, threadData: { ...data, [alpha.mainThreadId]: { ...data[alpha.mainThreadId], runs: { [run.id]: run } } } }));
  await render();
  const line = () => host.querySelector('.chat-activity');
  assert.equal(line()?.dataset.phase, 'waiting-user');
  assert.equal(host.querySelector('.chat-activity-label').textContent, 'Waiting for you');
  assert.equal(host.querySelector('.chat-activity-label.shimmer-text'), null, 'waiting does not animate');
  assert.match(host.querySelector('.chat-activity [role="status"]').textContent, /Waiting for you/, 'the transition is announced');
  await act(async () => useApp.setState((s) => ({ threads: {}, threadData: { ...s.threadData, [alpha.mainThreadId]: { ...s.threadData[alpha.mainThreadId], stale: true, runs: { [run.id]: { ...run, status: 'running' } } } } })));
  assert.equal(line()?.dataset.phase, 'catching-up');
  assert.equal(host.querySelector('.chat-activity-label').textContent, 'Checking on progress…');
  await act(async () => useApp.setState((s) => ({ threadData: { ...s.threadData, [alpha.mainThreadId]: { ...s.threadData[alpha.mainThreadId], stale: false, runs: { [run.id]: { ...run, status: 'completed' } } } } })));
  assert.equal(line(), null, 'a finished run leaves no line');
});

test('an idle chat shows no activity line and opens no extra stream', async () => {
  const opened = [];
  t3.stream = (tag, payload) => { opened.push(JSON.stringify([tag, payload])); return { cancel() {}, done: Promise.resolve() }; };
  await render();
  assert.equal(host.querySelector('.chat-activity'), null);
  assert.equal(new Set(opened).size, opened.length, 'every stream the idle chat holds is opened once');
});

test('day dividers relabel after midnight though no message changed', async () => {
  const RealDate = Date;
  const today = { ...message('today', 1), updatedAt: new RealDate().toISOString() };
  await act(async () => useApp.setState({ threadData: { ...data, [alpha.mainThreadId]: { loaded: true, items: { today }, runs: {}, requests: {} } } }));
  await render();
  const divider = () => host.querySelector(`time[datetime="${today.updatedAt}"]`)?.textContent;
  assert.equal(divider(), 'Today');
  const shift = 24 * 60 * 60 * 1000;
  globalThis.Date = class extends RealDate {
    constructor(...args: ConstructorParameters<typeof Date>) { if (args.length) super(...args); else super(RealDate.now() + shift); }
    static now() { return RealDate.now() + shift; }
  } as DateConstructor;
  try {
    await act(async () => window.dispatchEvent(new window.Event('focus')));
    assert.equal(divider(), 'Yesterday');
  } finally {
    globalThis.Date = RealDate;
  }
});
