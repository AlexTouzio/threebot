import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import postcss from "postcss";
import { buildOnce, domWindow, isModule, readBundledCss } from "./support.mts";

// Exercises Details -> Computer stream ownership, dock collapse/close, phone Back to conversation
// & OS back stack, and .computer-return styling across both Threebot and Grok Bot themes.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
} as unknown as typeof MessageChannel;

const window = domWindow(new Window({ url: "https://details-computer.test/", width: 1280, height: 860 }));
for (const key of [
  "window", "document", "navigator", "location", "HTMLElement", "Element", "Node",
  "Event", "MouseEvent", "KeyboardEvent", "FocusEvent", "PopStateEvent",
  "localStorage", "history", "requestAnimationFrame", "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof IntersectionObserver;
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const nativeMatchMedia = window.matchMedia.bind(window);
let pointer: "coarse" | "fine" = "fine";
function matches(query: string) {
  return query.split(",").some((condition) => nativeMatchMedia(condition
    .replace(/\(not \(pointer: coarse\)\)/g, pointer !== "coarse" ? "(min-width: 0px)" : "(width < 0px)")
    .replace(/\(pointer: (coarse|fine|none)\)/g, (_, value) => value === pointer ? "(min-width: 0px)" : "(width < 0px)")
  ).matches);
}
type MediaChange = { matches: boolean; media: string };
type FakeMediaList = {
  media: string; matches: boolean; listeners: Set<(event: MediaChange) => void>;
  addEventListener(type: string, listener: (event: MediaChange) => void): void;
  removeEventListener(type: string, listener: (event: MediaChange) => void): void;
};
const mediaLists = new Set<FakeMediaList>();
window.matchMedia = globalThis.matchMedia = ((media: string) => {
  const listeners: FakeMediaList["listeners"] = new Set();
  const list: FakeMediaList = {
    media, matches: matches(media), listeners,
    addEventListener(type, listener) { if (type === "change") listeners.add(listener); },
    removeEventListener(type, listener) { if (type === "change") listeners.delete(listener); },
  };
  mediaLists.add(list);
  return list as unknown as MediaQueryList;
}) as typeof matchMedia;

function setViewport(width: number, height: number, nextPointer: "coarse" | "fine") {
  pointer = nextPointer;
  window.happyDOM.setWindowSize({ width, height });
  for (const list of mediaLists) {
    const next = matches(list.media);
    if (next !== list.matches) {
      list.matches = next;
      for (const listener of list.listeners) listener({ matches: next, media: list.media });
    }
  }
}

const sockets: FakeSocket[] = [];
let maxConcurrentSockets = 0;
const openSockets = () => sockets.filter((socket) => socket.readyState === FakeSocket.OPEN);
class FakeSocket {
  static OPEN = 1;
  readyState = 1;
  url: string;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: string }) => void;
  constructor(url: string) {
    this.url = url;
    sockets.push(this);
    maxConcurrentSockets = Math.max(maxConcurrentSockets, openSockets().length);
  }
  send() {}
  close() { this.readyState = 3; }
}
globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "bot-details-computer-"));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' }, ssr: { noExternal: true },
  plugins: [{
    name: "details-computer-test",
    resolveId: (id) => (id.endsWith("virtual:details-computer") ? "\0details-computer" : undefined),
    load: (id) => id === "\0details-computer" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { Shell } from ${JSON.stringify(`${src}App.tsx`)};
      export { Details } from ${JSON.stringify(`${src}components/Details.tsx`)};
      export { ComputerDock } from ${JSON.stringify(`${src}components/ComputerDock.tsx`)};
      export { ComputerOverlay } from ${JSON.stringify(`${src}components/ComputerOverlay.tsx`)};
      export { useComputerDock, closeComputerDock, setComputerCollapsed } from ${JSON.stringify(`${src}lib/computerDock.ts`)};
      export { useApp, setDetailsOpen, openDialog } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
    transform: (code, id) => isModule(id, `${src}App.tsx`) ? { code: `${code}\nexport { Shell };`, map: null } : undefined,
  }],
  build: { ssr: "virtual:details-computer", write: false, rollupOptions: { output: { entryFileNames: "entry.mjs", chunkFileNames: "[name]-[hash].mjs" } } },
});
for (const output of bundle.output) {
  const path = join(directory, output.fileName);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, output.type === "chunk" ? output.code : output.source);
}
const mod = await import(pathToFileURL(join(directory, "entry.mjs")).href);
const {
  createElement: h, act, createRoot, Shell, Details, ComputerDock, ComputerOverlay,
  useComputerDock, closeComputerDock, setComputerCollapsed, useApp, setDetailsOpen, t3,
} = mod;

// Real CSS cascade from main.tsx: index.css -> mobile-chat.css -> threebot.css -> theme-grokbot.css.
const sheets = await Promise.all(["index.css", "mobile-chat.css", "threebot.css", "styles/theme-grokbot.css"].map(async (name) => ({
  name,
  css: postcss.parse(await readBundledCss(join(src, name))),
})));
function mountThemeStyles() {
  const style = document.createElement("style");
  style.textContent = sheets.map(({ css }) => {
    const selected = css.clone();
    selected.walkAtRules("media", (rule) => {
      if (matches(rule.params)) rule.replaceWith(...rule.nodes);
      else rule.remove();
    });
    selected.walkAtRules((rule) => { rule.remove(); });
    return selected.toString();
  }).join("\n");
  document.head.append(style);
  return style;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const settle = (fn: () => unknown) => act(async () => { await fn(); for (let i = 0; i < 6; i++) await flush(); });
const waitFor = async <T,>(read: () => T | null | undefined, label: string): Promise<T> => {
  for (let attempt = 0; attempt < 60; attempt++) {
    const value = read();
    if (value) return value;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  throw new Error(`Timed out waiting for ${label}`);
};
const serverTab = (tabId = "tab-1") => ({
  threadId: "thread-main", tabId, runtime: "server", profileId: "default",
  navStatus: { _tag: "Success", title: `Page ${tabId}`, url: `https://${tabId}.test/` },
});

const bot = {
  slug: "lab", name: "Lab Bot", shape: "sphere", color: "teal",
  mainThreadId: "thread-main", projectId: null, workspaceRoot: "/tmp/lab",
};

type Sub = { tag: string; cancelled: boolean; cancel(): void; done: Promise<void> };
let subs: Sub[];
let maxConcurrentSubs: number;
const activePreviewSubs = () => subs.filter((sub) => sub.tag === "subscribePreviewEvents" && !sub.cancelled);
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let restoreT3: (() => void) | undefined;
let originalFetch: typeof globalThis.fetch;

function mockT3(sessions = [serverTab()]) {
  subs = [];
  maxConcurrentSubs = 0;
  const origCall = t3.call;
  const origStream = t3.stream;
  t3.call = async (tag: string) => {
    if (tag === "preview.list") return { sessions, revision: 1, serverEpoch: "epoch-1" };
    return {};
  };
  t3.stream = (tag: string) => {
    const sub: Sub = { tag, cancelled: false, cancel() { this.cancelled = true; }, done: new Promise(() => {}) };
    subs.push(sub);
    if (tag === "subscribePreviewEvents") {
      maxConcurrentSubs = Math.max(maxConcurrentSubs, activePreviewSubs().length);
    }
    return sub;
  };
  restoreT3 = () => { t3.call = origCall; t3.stream = origStream; };
}

function WideDesk({ mainWidth = 1280 }: { mainWidth?: number }) {
  const dialog = useApp((s) => s.dialog);
  const detailsOpen = useApp((s) => s.detailsOpen);
  return h("div", null,
    h("main", {
      className: "app-main",
      ref: (el: HTMLElement | null) => {
        if (el) el.getBoundingClientRect = () => ({ width: mainWidth, height: 800, left: 0, top: 0, right: mainWidth, bottom: 800, x: 0, y: 0 } as DOMRect);
      },
    },
      h(ComputerDock, { bot, threadId: "thread-main" }),
      detailsOpen && h(Details, { bot, threadId: "thread-main" })),
    typeof dialog === "object" && dialog?.kind === "computer" && h(ComputerOverlay, { slug: dialog.slug }),
  );
}

beforeEach(() => {
  sockets.length = 0;
  maxConcurrentSockets = 0;
  setViewport(1280, 860, "fine");
  localStorage.clear();
  history.replaceState(null, "", "/");
  document.documentElement.dataset.uiStyle = "default";
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("Offline in mock DOM test"); }) as typeof fetch;
  useComputerDock.setState({ slug: null, collapsed: false, expanded: false, width: 480, zoom: "fit", tabs: {}, opened: {} });
  useApp.setState({
    bots: { lab: bot }, historicalBots: {}, selected: "lab", selectedThreadId: null,
    threads: {}, threadData: {}, tasks: [], routineAlerts: {}, routineRuns: {}, routineRunsStale: {},
    providers: [], projects: {}, page: null, exchangeBotSlug: null,
    detailsOpen: true, detailsTab: "computer", detailsWidth: 320, dialog: null, settings: null,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await settle(() => root.unmount());
  restoreT3?.();
  restoreT3 = undefined;
  globalThis.fetch = originalFetch;
  mediaLists.clear();
  document.body.replaceChildren();
  document.head.replaceChildren();
  document.documentElement.dataset.uiStyle = "default";
});

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true, force: true });
});

test("opening Computer from Details -> Computer relinquishes thumbnail and event stream to dock, never runs two streams, and stays closed on collapse", async () => {
  mockT3();
  await settle(() => root.render(h(WideDesk, { mainWidth: 1280 })));

  // Initial Details -> Computer preview owns one preview stream and one event stream.
  assert.equal(openSockets().length, 1);
  assert.equal(activePreviewSubs().length, 1);
  const thumbSocket = openSockets()[0];
  const thumbSub = activePreviewSubs()[0];

  // Opening Computer from Details hands off immediately to the dock without overlapping streams.
  const openBtn = host.querySelector<HTMLButtonElement>('[aria-label="Open Lab Bot’s browser"]');
  assert.ok(openBtn);
  await settle(() => openBtn.click());

  assert.equal(useComputerDock.getState().slug, "lab");
  assert.equal(useApp.getState().dialog, null);
  assert.equal(thumbSocket.readyState, 3, "thumbnail WebSocket closed on handoff");
  assert.equal(thumbSub.cancelled, true, "thumbnail event stream cancelled on handoff");
  assert.equal(openSockets().length, 1, "only the docked ComputerView holds a WebSocket");
  assert.equal(activePreviewSubs().length, 1, "only the docked ComputerView subscribes to preview events");
  assert.equal(maxConcurrentSockets, 1, "never opened two preview WebSockets at once");
  assert.equal(maxConcurrentSubs, 1, "never opened two preview event streams at once");

  // Details stays open, preserves its tab navigation, and shows a non-empty quiet card.
  const detailsPanel = host.querySelector<HTMLElement>("#details-panel-computer");
  assert.ok(detailsPanel);
  assert.ok(detailsPanel.querySelector("button"), "Details area is not empty");
  assert.equal(detailsPanel.querySelector(".computer-screen"), null, "no duplicate ComputerScreen in Details");
  assert.deepEqual([...host.querySelectorAll('[role="tab"]')].map((el) => el.textContent?.trim()), ["Details", "Library", "Computer"]);

  // Collapsing the dock stops its stream and must NOT reopen the Details thumbnail or event stream.
  await settle(() => setComputerCollapsed(true));
  assert.equal(openSockets().length, 0, "no WebSocket open while collapsed");
  assert.equal(activePreviewSubs().length, 0, "no event stream open while collapsed");
  const showBtn = detailsPanel.querySelector<HTMLButtonElement>('[aria-label="Show Lab Bot’s computer"]');
  assert.ok(showBtn, "Details offers an explicit action to view again");

  // Explicitly choosing to view re-expands the dock with a single stream.
  await settle(() => showBtn.click());
  assert.equal(useComputerDock.getState().collapsed, false);
  assert.equal(openSockets().length, 1);
  assert.equal(activePreviewSubs().length, 1);
  assert.equal(maxConcurrentSockets, 1);
  assert.equal(maxConcurrentSubs, 1);

  // Closing the dock also keeps Details quiet until the user chooses to view again.
  await settle(() => closeComputerDock());
  assert.equal(openSockets().length, 0);
  assert.equal(activePreviewSubs().length, 0);

  // Leaving and re-entering the Computer tab mounts a fresh thumbnail preview.
  await settle(() => host.querySelector<HTMLButtonElement>("#details-tab-details")!.click());
  await settle(() => useApp.setState({ detailsTab: "computer" }));
  assert.equal(openSockets().length, 1);
  assert.equal(activePreviewSubs().length, 1);
});

test("opening Computer dialog when main area cannot dock relinquishes Details thumbnail immediately and never runs two streams", async () => {
  mockT3();
  await settle(() => root.render(h(WideDesk, { mainWidth: 700 })));
  assert.equal(openSockets().length, 1);
  assert.equal(activePreviewSubs().length, 1);

  const openBtn = host.querySelector<HTMLButtonElement>('[aria-label="Open Lab Bot’s browser"]');
  assert.ok(openBtn);
  await settle(() => openBtn.click());

  assert.deepEqual(useApp.getState().dialog, { kind: "computer", slug: "lab" });
  assert.equal(useComputerDock.getState().slug, null);
  assert.equal(openSockets().length, 1);
  assert.equal(activePreviewSubs().length, 1);
  assert.equal(maxConcurrentSockets, 1);
  assert.equal(maxConcurrentSubs, 1);

  // Closing the dialog leaves zero background streams in Details until the user chooses to view.
  const backBtn = host.querySelector<HTMLButtonElement>('[aria-label="Back to conversation"]');
  assert.ok(backBtn);
  await settle(() => backBtn.click());
  assert.equal(useApp.getState().dialog, null);
  assert.equal(openSockets().length, 0);
  assert.equal(activePreviewSubs().length, 0);
});

test("same-Bot collapsed dock suppresses thumbnail stream on mount, while another Bot's dock does not", async () => {
  mockT3();
  useComputerDock.setState({ slug: "other-bot", collapsed: false });
  await settle(() => root.render(h(Details, { bot, threadId: "thread-main" })));
  assert.equal(openSockets().length, 1, "different Bot's dock does not block Lab Bot's thumbnail");
  assert.equal(activePreviewSubs().length, 1);

  // Switching dock to the same Bot in collapsed state relinquishes immediately.
  await settle(() => useComputerDock.setState({ slug: "lab", collapsed: true }));
  assert.equal(openSockets().length, 0);
  assert.equal(activePreviewSubs().length, 0);

  // Remounting Details -> Computer while the same Bot's dock is collapsed opens zero streams.
  const socketsBefore = sockets.length;
  const subsBefore = subs.length;
  await settle(() => root.unmount());
  root = createRoot(host);
  await settle(() => root.render(h(Details, { bot, threadId: "thread-main" })));
  assert.equal(sockets.length, socketsBefore);
  assert.equal(subs.length, subsBefore);
});

test("on phone, opening Computer from Details -> Computer lets Back to conversation return to chat with an intact OS back stack", async () => {
  mockT3();
  setViewport(390, 844, "coarse");
  useApp.setState({ detailsOpen: false, detailsTab: "details", dialog: null, selected: "lab", selectedThreadId: "thread-main" });
  await settle(() => root.render(h(Shell)));
  assert.deepEqual(history.state?.view, "chat");

  // Open Details overlay on phone, then switch to Details -> Computer (LazyDetails resolves async).
  await settle(() => setDetailsOpen(true));
  assert.equal(history.state?.view, "overlay");
  await waitFor(() => host.querySelector(".bot-details"), "LazyDetails");
  await settle(() => useApp.setState({ detailsTab: "computer" }));
  const openBtn = await waitFor(() => host.querySelector<HTMLButtonElement>('[aria-label="Open Lab Bot’s browser"]'), "Details computer card");
  await waitFor(() => openSockets().length === 1 ? true : null, "Details thumbnail WebSocket");
  assert.equal(openSockets().length, 1);
  assert.equal(activePreviewSubs().length, 1);

  // Tap Computer thumbnail: atomically closes Details and opens full-screen Computer without extra history push or spurious back.
  await settle(() => openBtn.click());
  const backToChat = await waitFor(() => document.querySelector<HTMLButtonElement>('[aria-label="Back to conversation"]'), "ComputerOverlay back button");
  assert.equal(useApp.getState().detailsOpen, false, "Details closes when Computer opens on phone");
  assert.deepEqual(useApp.getState().dialog, { kind: "computer", slug: "lab" });
  assert.equal(history.state?.view, "overlay", "single overlay history entry stays intact");
  assert.equal(openSockets().length, 1);
  assert.equal(activePreviewSubs().length, 1);
  assert.equal(maxConcurrentSockets, 1);
  assert.equal(maxConcurrentSubs, 1);

  // Tapping "Back to conversation" returns directly to chat (not Details) and pops the overlay entry.
  await settle(() => backToChat.click());
  assert.equal(useApp.getState().dialog, null);
  assert.equal(useApp.getState().detailsOpen, false, "Back to conversation lands in chat, not Details");
  assert.equal(useApp.getState().selected, "lab");
  assert.equal(history.state?.view, "chat", "history popped cleanly back to chat");
  assert.ok(host.querySelector(".chat-view"));
  assert.equal(openSockets().length, 0);
  assert.equal(activePreviewSubs().length, 0);

  // Reopen Details -> Computer and confirm OS Back also lands directly in chat, then OS Back reaches Bot list.
  await settle(() => setDetailsOpen(true));
  const reopenBtn = await waitFor(() => host.querySelector<HTMLButtonElement>('[aria-label="Open Lab Bot’s browser"]'), "reopened Details computer card");
  await settle(() => reopenBtn.click());
  await waitFor(() => document.querySelector('[aria-label="Back to conversation"]'), "reopened ComputerOverlay");
  assert.equal(history.state?.view, "overlay");
  await settle(() => { history.back(); });
  assert.equal(history.state?.view, "chat");
  assert.equal(useApp.getState().dialog, null);
  assert.equal(useApp.getState().detailsOpen, false);
  assert.equal(useApp.getState().selected, "lab");

  // Pressing OS Back from chat cleanly reaches the Bot list (no stale overlay entries left on the stack).
  await settle(() => { history.back(); });
  assert.equal(history.state?.view, "list");
  assert.equal(useApp.getState().selected, null);
});

test("computer-return matches chat-actions and keeps a >=44px tap target in both themes on narrow widths", () => {
  for (const styleName of ["default", "grokbot"] as const) {
    document.documentElement.dataset.uiStyle = styleName;
    for (const [width, height, input] of [[390, 844, "coarse"], [760, 390, "fine"], [1024, 768, "coarse"]] as const) {
      setViewport(width, height, input);
      const style = mountThemeStyles();
      host.innerHTML = `<header class="chat-header"><button class="chat-back"></button><div class="chat-header-actions"><button class="computer-return"></button><button class="chat-actions"></button></div></header>`;
      const ret = getComputedStyle(host.querySelector(".computer-return")!);
      const actStyle = getComputedStyle(host.querySelector(".chat-actions")!);
      assert.ok(Number.parseFloat(ret.width) >= 44, `${styleName} ${width}x${height} ${input}: width ${ret.width} >= 44px`);
      assert.ok(Number.parseFloat(ret.height) >= 44, `${styleName} ${width}x${height} ${input}: height ${ret.height} >= 44px`);
      assert.equal(ret.width, actStyle.width, `${styleName} ${width}x${height}: width matches chat-actions`);
      assert.equal(ret.height, actStyle.height, `${styleName} ${width}x${height}: height matches chat-actions`);
      assert.equal(ret.borderTopWidth, actStyle.borderTopWidth, `${styleName} ${width}x${height}: border matches chat-actions`);
      assert.equal(ret.backgroundColor, actStyle.backgroundColor, `${styleName} ${width}x${height}: background matches chat-actions`);
      assert.equal(ret.boxShadow, actStyle.boxShadow, `${styleName} ${width}x${height}: shadow matches chat-actions`);
      style.remove();
    }

    // Desktop consistency (wide fine pointer): Grok Bot gives both buttons the same frosted glass treatment,
    // and Threebot keeps both borderless and transparent.
    setViewport(1440, 900, "fine");
    const desktopStyle = mountThemeStyles();
    host.innerHTML = `<header class="chat-header"><div class="chat-header-actions"><button class="computer-return"></button><button class="chat-actions"></button></div></header>`;
    const ret = getComputedStyle(host.querySelector(".computer-return")!);
    const actStyle = getComputedStyle(host.querySelector(".chat-actions")!);
    assert.equal(ret.borderTopWidth, actStyle.borderTopWidth, `${styleName} desktop: border matches chat-actions`);
    assert.equal(ret.backgroundColor, actStyle.backgroundColor, `${styleName} desktop: background matches chat-actions`);
    assert.equal(ret.boxShadow, actStyle.boxShadow, `${styleName} desktop: shadow matches chat-actions`);
    desktopStyle.remove();
  }
});
