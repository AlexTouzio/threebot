import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window as HappyWindow } from "happy-dom";
import { buildOnce, domWindow, isModule } from "./support.mts";
import {
  MAX_SHARE_TEXT, SHARE_CACHE, isShareId, readShare, shareBase, shareKey, storeTextShare,
  type SharePayload,
} from "../src/lib/shareTarget.ts";
import {
  MAX_NATIVE_SHARE_MESSAGE_CHARS, NATIVE_SHARE_TYPE, installNativeAndroidShare, isAndroidWebView, isHttpOrigin, parseNativeSharePayload,
} from "../src/lib/nativeShare.ts";

// Real Shell, useNavigationHistory, ShareDialog, store, composer drafts and native Android share
// listener; only Cache Storage, T3 transport and HTTP are replaced at the boundary.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};

const ANDROID_WV_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36";
const THREEBOT_ANDROID_UA = `${ANDROID_WV_UA} ThreebotAndroid/0.1.54`;
const CHROME_PWA_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36";
const DESKTOP_CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const THREEBOT_IOS_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 ThreebotiOS/0.1.54";

const window = domWindow(new HappyWindow({
  url: "https://bot.example/",
  width: 390,
  height: 844,
  settings: { device: { prefersReducedMotion: "reduce" } },
}));
for (const key of [
  "window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent",
  "KeyboardEvent", "MessageEvent", "PopStateEvent", "localStorage", "sessionStorage", "location",
  "history", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "IntersectionObserver", "File",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) {
  return (this.hidden ? [] : [{ width: 32, height: 32 }]) as unknown as DOMRectList;
};

const nativeMatchMedia = window.matchMedia.bind(window);
let pointer = "coarse";
function matches(query: string) {
  return query.split(",").some((condition) => nativeMatchMedia(condition
    .replace(/\(not \(pointer: coarse\)\)/g, pointer !== "coarse" ? "(min-width: 0px)" : "(width < 0px)")
    .replace(/\(pointer: (coarse|fine|none)\)/g, (_, value) => value === pointer ? "(min-width: 0px)" : "(width < 0px)"),
  ).matches);
}
window.matchMedia = globalThis.matchMedia = ((media: string) => ({
  media,
  matches: matches(media),
  addEventListener() {},
  removeEventListener() {},
})) as unknown as typeof window.matchMedia;

function setUserAgent(ua: string) {
  Object.defineProperty(window.navigator, "userAgent", { configurable: true, value: ua });
}
setUserAgent(ANDROID_WV_UA);

type Stored = { body: ArrayBuffer; status: number; headers: Headers };
function memoryCacheStorage() {
  const stores = new Map<string, Map<string, Stored>>();
  const keyOf = (request: RequestInfo | URL) => typeof request === "string" ? request : request instanceof URL ? request.href : request.url;
  return {
    stores,
    async open(name: string) {
      if (!stores.has(name)) stores.set(name, new Map());
      const data = stores.get(name)!;
      return {
        async put(request: RequestInfo | URL, response: Response) {
          data.set(keyOf(request), { body: await response.arrayBuffer(), status: response.status, headers: new Headers(response.headers) });
        },
        async match(request: RequestInfo | URL) {
          const stored = data.get(keyOf(request));
          return stored ? new window.Response(stored.body.slice(0), { status: stored.status, headers: stored.headers }) : undefined;
        },
        async delete(request: RequestInfo | URL) { return data.delete(keyOf(request)); },
        async keys() { return [...data.keys()].map((url) => new Request(url)); },
      };
    },
  };
}
const storage = memoryCacheStorage();
Object.defineProperty(globalThis, "caches", { configurable: true, value: storage });

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "native-share-test",
    resolveId: (id) => id.endsWith("virtual:native-share") ? "\0native-share" : undefined,
    load: (id) => id === "\0native-share" ? `
      export { createElement as h, act } from "react";
      export { createRoot } from "react-dom/client";
      export { Shell } from ${JSON.stringify(`${src}App.tsx`)};
      export { useApp, openDialog } from ${JSON.stringify(`${src}store.ts`)};
      export { chatDraft } from ${JSON.stringify(`${src}lib/chatDrafts.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined,
    transform: (code, id) => isModule(id, `${src}App.tsx`) ? { code: `${code}\nexport { Shell };`, map: null } : undefined,
  }],
  ssr: { noExternal: true },
  build: {
    ssr: "virtual:native-share",
    write: false,
    rollupOptions: { output: { entryFileNames: "entry.mjs", chunkFileNames: "[name]-[hash].mjs" } },
  },
});
const directory = await mkdtemp(join(tmpdir(), "bot-native-share-"));
for (const output of bundle.output) {
  const file = join(directory, output.fileName);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, output.type === "chunk" ? output.code : output.source);
}
const { h, act, createRoot, Shell, useApp, openDialog, chatDraft, t3 } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

const bot = (slug: string, name: string, day: number) => ({
  slug, workspaceRoot: `/bots/${slug}`, name, label: `${name} Bot`, shape: "sphere", color: "teal", section: null,
  pinned: false, hidden: false, primary: slug === "alpha", creator: false, notifications: true, projectId: `project-${slug}`,
  mainThreadId: `thread-${slug}`, createdAt: `2026-01-0${day}T00:00:00Z`, updatedAt: `2026-01-0${day}T00:00:00Z`,
});
const alpha = bot("alpha", "Alpha", 1);
const beta = bot("beta", "Beta", 2);

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
const settle = async () => { await act(async () => { await flush(); }); };
const button = (text: string, scope: ParentNode = document) => [...scope.querySelectorAll("button")].find((el) => el.textContent?.trim() === text);
const labeled = <T extends Element = HTMLElement>(label: string, scope: ParentNode = document) => scope.querySelector<T>(`[aria-label="${label}"]`);
const typeInto = async (element: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  const prototype = element.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const key = async (element: Element, value: string) => act(async () => {
  element.dispatchEvent(new window.KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }));
});
const click = async (element: Element | null | undefined) => {
  assert.ok(element, "control exists");
  await act(async () => { (element as HTMLElement).click(); });
};
const shareCacheKeys = async () => (await storage.open(SHARE_CACHE)).keys();

type DispatchOptions = {
  target?: Window;
  origin?: string;
  source?: unknown;
  isTrusted?: boolean;
  ports?: unknown[];
};

function dispatchWebMessage(data: unknown, options: DispatchOptions = {}) {
  const target = options.target ?? window;
  const replies: unknown[] = [];
  const defaultPort = { postMessage(value: unknown) { replies.push(value); } };
  const ports = options.ports ?? [defaultPort];
  const event = new window.MessageEvent("message", { data, origin: options.origin ?? "" });
  Object.defineProperty(event, "isTrusted", { configurable: true, value: options.isTrusted ?? true });
  Object.defineProperty(event, "source", { configurable: true, value: "source" in options ? options.source : null });
  Object.defineProperty(event, "ports", { configurable: true, value: ports });
  (target as unknown as EventTarget).dispatchEvent(event as unknown as Event);
  return { replies, port: defaultPort };
}

const installShare = (over: Partial<Parameters<typeof installNativeAndroidShare>[0]> = {}) =>
  installNativeAndroidShare({ store: useApp, open: openDialog, bootWaitMs: 50, ...over });

async function waitForDialogText(pattern: RegExp, attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    if (pattern.test(document.body.textContent ?? "")) return;
    await settle();
  }
  assert.match(document.body.textContent ?? "", pattern);
}

let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
let commands: any[];
let fetchCalls: unknown[];
let stopNativeShare: (() => void) | null = null;
const consoleCalls: Array<[string, unknown[]]> = [];
const originalConsole = {
  log: console.log,
  warn: console.warn,
  error: console.error,
  info: console.info,
  debug: console.debug,
};

function spyConsole() {
  consoleCalls.length = 0;
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    console[level] = (...args: unknown[]) => { consoleCalls.push([level, args]); };
  }
}

function restoreConsole() {
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    console[level] = originalConsole[level];
  }
}

beforeEach(async () => {
  pointer = "coarse";
  setUserAgent(ANDROID_WV_UA);
  localStorage.clear();
  sessionStorage.clear();
  storage.stores.clear();
  history.replaceState(null, "", "https://bot.example/");
  commands = [];
  fetchCalls = [];
  useApp.setState({
    auth: "ready",
    bots: { alpha, beta },
    historicalBots: {},
    threads: {},
    threadData: {},
    tasks: [],
    selected: "alpha",
    selectedThreadId: null,
    exchangeBotSlug: null,
    page: null,
    projectItemId: null,
    selectedRoom: null,
    detailsOpen: false,
    dialog: null,
    toast: null,
    offline: false,
    connection: "open",
    projects: {},
    providers: [{ id: "openai", enabled: true, status: "ready" }],
    providersLoaded: true,
    settings: { userName: "Sample", theme: "light", accent: "bot", timezone: "UTC", sections: [], autoReview: true, rules: { alwaysAsk: [], allowWithoutAsking: [] } },
  });
  t3.stream = () => ({ cancel() {}, done: Promise.resolve(), live: () => false });
  t3.dispatch = async (command: unknown) => { commands.push(command); return { sequence: commands.length }; };
  t3.call = async (method: string) => {
    if (method === "preview.list") return { sessions: [] };
    if (method === "projects.listEntries") return { entries: [], truncated: false };
    throw new Error(`Unexpected RPC: ${method}`);
  };
  globalThis.fetch = async (url: unknown) => { fetchCalls.push(url); throw new Error(`Unexpected fetch: ${String(url)}`); };
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  restoreConsole();
  stopNativeShare?.();
  stopNativeShare = null;
  await act(async () => root.unmount());
  host.remove();
  document.body.replaceChildren();
});

after(async () => {
  restoreConsole();
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true, force: true });
});

test("UA, origin and payload helpers accept Android WebView shares and reject normal browsers and malformed/oversize payloads", () => {
  assert.equal(isAndroidWebView(ANDROID_WV_UA), true);
  assert.equal(isAndroidWebView(THREEBOT_ANDROID_UA), true);
  assert.equal(isAndroidWebView("Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36"), true);
  assert.equal(isAndroidWebView(CHROME_PWA_UA), false);
  assert.equal(isAndroidWebView(DESKTOP_CHROME_UA), false);
  assert.equal(isAndroidWebView(THREEBOT_IOS_UA), false);
  assert.equal(isAndroidWebView(""), false);

  assert.equal(isHttpOrigin("https://bot.example"), true);
  assert.equal(isHttpOrigin("http://127.0.0.1:4173"), true);
  assert.equal(isHttpOrigin("null"), false);
  assert.equal(isHttpOrigin(""), false);
  assert.equal(isHttpOrigin("file://"), false);
  assert.equal(isHttpOrigin("javascript:alert(1)"), false);

  assert.equal(parseNativeSharePayload(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "  Hello\nWorld  " })), "Hello\nWorld");
  assert.equal(parseNativeSharePayload(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "a".repeat(MAX_SHARE_TEXT) })), "a".repeat(MAX_SHARE_TEXT));
  assert.equal(parseNativeSharePayload(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "a".repeat(MAX_SHARE_TEXT + 1) })), null);
  assert.equal(parseNativeSharePayload(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: `${" ".repeat(MAX_SHARE_TEXT)}a` })), null);
  assert.equal(parseNativeSharePayload("x".repeat(MAX_NATIVE_SHARE_MESSAGE_CHARS + 1)), null);
  assert.equal(parseNativeSharePayload(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "   \n\t " })), null);
  assert.equal(parseNativeSharePayload(JSON.stringify({ type: "other", text: "Hello" })), null);
  assert.equal(parseNativeSharePayload(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: 42 })), null);
  assert.equal(parseNativeSharePayload(JSON.stringify({ text: "Hello" })), null);
  assert.equal(parseNativeSharePayload("{broken"), null);
  assert.equal(parseNativeSharePayload("null"), null);
  assert.equal(parseNativeSharePayload("[]"), null);
  assert.equal(parseNativeSharePayload({ type: NATIVE_SHARE_TYPE, text: "Hello" }), null);
  assert.equal(parseNativeSharePayload('{"__proto__":{"type":"threebot.share"},"text":"Hello"}'), null);
});

test("incoming Android share opens existing ShareDialog via Web Share Target storage with no auto-send, URL leak or logs", async () => {
  await act(async () => root.render(h(Shell)));
  await settle();
  const draft = chatDraft(alpha, alpha.mainThreadId);
  await act(async () => { draft.setText("Unsent chat draft"); });
  stopNativeShare = installShare();
  fetchCalls.length = 0;

  const secretText = "Private link https://secret.example/token=xyz123\nRead paragraph two";
  const channel = new globalThis.MessageChannel();
  const replyPromise = new Promise<unknown>((resolve) => {
    channel.port1.onmessage = (event) => resolve(event.data);
  });

  spyConsole();
  await act(async () => {
    dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: secretText }), { ports: [channel.port2] });
    await flush();
  });
  const reply = await replyPromise;
  channel.port1.close();
  channel.port2.close();
  restoreConsole();

  assert.equal(reply, "ok");
  assert.deepEqual(consoleCalls, [], "no share text or noise is logged");
  assert.equal(commands.length, 0, "share never auto-sends");
  assert.equal(fetchCalls.length, 0, "share makes no network requests on arrival");

  const dialog = useApp.getState().dialog;
  assert.ok(dialog && typeof dialog === "object" && dialog.kind === "share" && isShareId(dialog.id));
  assert.equal(location.href.includes("secret.example"), false, "no shared text in URL");
  assert.equal(location.href.includes("xyz123"), false, "no shared token in URL");
  assert.equal(location.search.includes("share="), false, "no ?share param added to URL");
  assert.equal(JSON.stringify(history.state).includes("secret.example"), false, "no shared text in history state");
  assert.equal(localStorage.getItem("bot.pendingShare"), null);

  const stored = await readShare(storage, shareBase(location.href), dialog.id);
  assert.equal(stored.state, "ready");
  assert.equal(stored.payload.v, 1);
  assert.equal(stored.payload.text, secretText);
  assert.equal(stored.payload.title, "");
  assert.equal(stored.payload.url, "");
  assert.deepEqual(stored.payload.files, []);

  await waitForDialogText(/Share to a Bot/);
  await waitForDialogText(/Read paragraph two/);

  const alphaRow = [...document.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")]
    .find((el) => el.textContent?.trim().startsWith("Alpha"));
  await click(alphaRow);
  await click(button("Send to Alpha"));
  await settle();
  await settle();
  assert.equal(commands.length, 1);
  assert.equal(commands[0].type, "message.dispatch");
  assert.equal(commands[0].threadId, "thread-alpha");
  assert.equal(commands[0].commandId, dialog.id);
  assert.equal(commands[0].text, secretText);
  assert.equal(useApp.getState().dialog, null);
  assert.equal(draft.getSnapshot().text, "Unsent chat draft", "existing Bot composer draft stays untouched");
  assert.deepEqual(await shareCacheKeys(), [], "share cache is cleared after send");
});

test("ThreebotAndroid UA token also activates native share handoff and nested base paths match ShareDialog", async () => {
  setUserAgent(THREEBOT_ANDROID_UA);
  history.replaceState(null, "", "https://bot.example/nested/bot/?bot=alpha");
  await act(async () => root.render(h(Shell)));
  stopNativeShare = installShare();

  const { replies } = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Nested handoff" }));
  await settle();
  assert.deepEqual(replies, ["ok"]);
  await waitForDialogText(/Nested handoff/);
  const dialog = useApp.getState().dialog as { kind: "share"; id: string };
  const stored = await readShare(storage, shareBase("https://bot.example/nested/bot/"), dialog.id);
  assert.equal(stored.state, "ready");
  assert.equal(stored.payload.text, "Nested handoff");
});

test("cold-start share waits for boot auth to settle: accepts ready, rejects signed-out and timeouts", async () => {
  useApp.setState({ auth: "loading" });
  stopNativeShare = installShare({ bootWaitMs: 80 });

  const warmReady = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Cold start text" }));
  await settle();
  assert.deepEqual(warmReady.replies, [], "waits while auth is loading");
  assert.deepEqual(await shareCacheKeys(), [], "writes nothing before auth is confirmed");
  assert.equal(useApp.getState().dialog, null);

  await act(async () => { useApp.setState({ auth: "ready" }); await flush(); });
  assert.deepEqual(warmReady.replies, ["ok"]);
  assert.ok(useApp.getState().dialog && typeof useApp.getState().dialog === "object" && useApp.getState().dialog.kind === "share");

  // Reset and verify signed-out resolution rejects immediately with no writes.
  useApp.setState({ auth: "loading", dialog: null });
  await settle();
  storage.stores.clear();
  const signedOutAttempt = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Signed out cold" }));
  await act(async () => { useApp.setState({ auth: "access" }); await flush(); });
  assert.deepEqual(signedOutAttempt.replies, ["error"]);
  assert.deepEqual(await shareCacheKeys(), []);
  assert.equal(useApp.getState().dialog, null);

  // Reset and verify stalled boot times out cleanly with "error".
  useApp.setState({ auth: "loading", dialog: null });
  const stalled = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Stalled boot" }));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(stalled.replies, ["error"]);
  assert.deepEqual(await shareCacheKeys(), []);
  assert.equal(useApp.getState().dialog, null);
});

test("signed-out states immediately reject native shares without writing storage or logging", async () => {
  stopNativeShare = installShare();
  spyConsole();
  for (const auth of ["access", "password", "error"] as const) {
    useApp.setState({ auth, dialog: null });
    const { replies } = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: `Blocked ${auth}` }));
    await settle();
    assert.deepEqual(replies, ["error"], `auth=${auth} returns error`);
    assert.equal(useApp.getState().dialog, null);
    assert.deepEqual(await shareCacheKeys(), []);
  }
  assert.deepEqual(consoleCalls, []);
});

test("normal browsers, Chrome PWA, iOS, subframes, cross-origin, sandboxed iframes and untrusted events are ignored", async () => {
  // Normal browsers and Chrome PWA never activate the native WebView listener.
  for (const ua of [DESKTOP_CHROME_UA, CHROME_PWA_UA, THREEBOT_IOS_UA]) {
    setUserAgent(ua);
    const stop = installShare();
    const { replies } = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Browser spoof" }));
    await settle();
    stop();
    assert.deepEqual(replies, [], `no reply for UA: ${ua}`);
    assert.equal(useApp.getState().dialog, null);
    assert.deepEqual(await shareCacheKeys(), []);
  }

  // Subframe window is ignored.
  setUserAgent(ANDROID_WV_UA);
  const fakeParent = {} as Window;
  const subframeListeners: Array<(event: MessageEvent) => void> = [];
  const subframeWin = {
    top: fakeParent,
    parent: fakeParent,
    location: window.location,
    navigator: window.navigator,
    document: window.document,
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
    addEventListener(_type: string, fn: (event: MessageEvent) => void) { subframeListeners.push(fn); },
    removeEventListener() {},
  } as unknown as Window;
  const stopSub = installShare({ win: subframeWin });
  stopSub();
  assert.equal(subframeListeners.length, 0, "subframes do not attach a native share listener");

  // Non-HTTP origin is ignored.
  const opaqueListeners: Array<(event: MessageEvent) => void> = [];
  const opaqueWin = {
    location: { origin: "null", href: "file:///index.html" },
    navigator: window.navigator,
    document: window.document,
    addEventListener(_type: string, fn: (event: MessageEvent) => void) { opaqueListeners.push(fn); },
    removeEventListener() {},
  } as unknown as Window;
  Object.defineProperty(opaqueWin, "top", { value: opaqueWin });
  Object.defineProperty(opaqueWin, "parent", { value: opaqueWin });
  installShare({ win: opaqueWin })();
  assert.equal(opaqueListeners.length, 0, "opaque/file origins do not attach a listener");

  // Inside Android WebView: reject cross-origin, sandboxed iframe ("null"), same-origin Window,
  // non-null source, and synthetic untrusted events silently (no reply on port!).
  stopNativeShare = installShare();
  const payload = JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Spoof attempt" });
  const rejectedCases: Array<[string, DispatchOptions]> = [
    ["cross-origin with source", { origin: "https://evil.example", source: {} }],
    ["cross-origin detached (null source)", { origin: "https://evil.example", source: null }],
    ["sandboxed iframe with source", { origin: "null", source: {} }],
    ["sandboxed iframe detached (null source)", { origin: "null", source: null }],
    ["same-origin window.postMessage", { origin: location.origin, source: window }],
    ["same-origin detached", { origin: location.origin, source: null }],
    ["empty origin with non-null source", { origin: "", source: window }],
    ["synthetic untrusted event", { origin: "", source: null, isTrusted: false }],
  ];
  for (const [label, opts] of rejectedCases) {
    const { replies } = dispatchWebMessage(payload, opts);
    await settle();
    assert.deepEqual(replies, [], `${label} gets no reply`);
    assert.equal(useApp.getState().dialog, null, `${label} opens no dialog`);
    assert.deepEqual(await shareCacheKeys(), [], `${label} writes nothing to cache`);
  }
});

test("malformed, oversize, wrong-port and storage-failing requests reply error without touching dialog or cache", async () => {
  stopNativeShare = installShare();
  spyConsole();

  // Zero ports: rejected silently (no port to answer).
  dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "No port" }), { ports: [] });
  await settle();
  assert.equal(useApp.getState().dialog, null);
  assert.deepEqual(await shareCacheKeys(), []);

  // Two ports: rejected with "error" on the first port, nothing stored or opened.
  const firstReplies: unknown[] = [];
  const secondReplies: unknown[] = [];
  dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Two ports" }), {
    ports: [
      { postMessage(v: unknown) { firstReplies.push(v); } },
      { postMessage(v: unknown) { secondReplies.push(v); } },
    ],
  });
  await settle();
  assert.deepEqual(firstReplies, ["error"]);
  assert.deepEqual(secondReplies, []);
  assert.equal(useApp.getState().dialog, null);
  assert.deepEqual(await shareCacheKeys(), []);

  const badPayloads: unknown[] = [
    { type: NATIVE_SHARE_TYPE, text: "not a JSON string" },
    "",
    "{bad json",
    "null",
    "[]",
    JSON.stringify({ type: "wrong.type", text: "Hello" }),
    JSON.stringify({ type: NATIVE_SHARE_TYPE }),
    JSON.stringify({ type: NATIVE_SHARE_TYPE, text: 123 }),
    JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "   \n\t " }),
    JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "x".repeat(MAX_SHARE_TEXT + 1) }),
    "z".repeat(MAX_NATIVE_SHARE_MESSAGE_CHARS + 1),
  ];
  for (const data of badPayloads) {
    const { replies } = dispatchWebMessage(data);
    await settle();
    assert.deepEqual(replies, ["error"]);
    assert.equal(useApp.getState().dialog, null);
    assert.deepEqual(await shareCacheKeys(), []);
  }

  // Exact MAX_SHARE_TEXT boundary is accepted (not clipped or falsely rejected).
  const maxBoundary = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "m".repeat(MAX_SHARE_TEXT) }));
  await settle();
  assert.deepEqual(maxBoundary.replies, ["ok"]);
  const maxDialog = useApp.getState().dialog as { kind: "share"; id: string };
  assert.equal(maxDialog?.kind, "share");
  const maxStored = await readShare(storage, shareBase(location.href), maxDialog.id);
  assert.equal(maxStored.state, "ready");
  assert.equal(maxStored.payload.text.length, MAX_SHARE_TEXT);
  useApp.setState({ dialog: null });
  await settle();

  // Storage failure returns "error" cleanly.
  stopNativeShare();
  stopNativeShare = installShare({
    storage: () => ({ open: async () => { throw new Error("QuotaExceededError"); } }),
  });
  const failing = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Storage throws" }));
  await settle();
  assert.deepEqual(failing.replies, ["error"]);
  assert.equal(useApp.getState().dialog, null);

  // Missing Cache API returns "error" cleanly.
  stopNativeShare();
  stopNativeShare = installShare({ storage: () => null });
  const noCache = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "No Cache API" }));
  await settle();
  assert.deepEqual(noCache.replies, ["error"]);
  assert.equal(useApp.getState().dialog, null);

  assert.deepEqual(consoleCalls, [], "negative paths never log share payloads or errors");
});

test("incoming share never overwrites an open ShareDialog, another store dialog, a local modal, or an in-flight share", async () => {
  await act(async () => root.render(h(Shell)));
  stopNativeShare = installShare();

  // 1. Open ShareDialog with share #1 and type a note.
  const first = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "First share text" }));
  await settle();
  assert.deepEqual(first.replies, ["ok"]);
  await waitForDialogText(/First share text/);
  const firstDialog = useApp.getState().dialog as { kind: "share"; id: string };
  await typeInto(labeled<HTMLTextAreaElement>("Add a note")!, "My half-written note");

  // Share #2 must fail without overwriting the open ShareDialog or its cache entry.
  const second = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Second share text" }));
  await settle();
  assert.deepEqual(second.replies, ["error"]);
  assert.deepEqual(useApp.getState().dialog, firstDialog);
  assert.equal(labeled<HTMLTextAreaElement>("Add a note")?.value, "My half-written note");
  const preserved = await readShare(storage, shareBase(location.href), firstDialog.id);
  assert.equal(preserved.state, "ready");
  assert.equal(preserved.payload.text, "First share text");

  // 2. Another store dialog (e.g., Settings) open.
  await act(async () => { useApp.setState({ dialog: "settings" }); await flush(); });
  const overSettings = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Over settings" }));
  await settle();
  assert.deepEqual(overSettings.replies, ["error"]);
  assert.equal(useApp.getState().dialog, "settings");
  assert.deepEqual(await shareCacheKeys(), []);

  // 3. A local-state modal (not tracked in useApp.dialog, e.g. FirstRunWizard / AvatarEditor) open.
  await act(async () => { useApp.setState({ dialog: null }); await flush(); });
  const localModal = document.createElement("div");
  localModal.setAttribute("data-bot-modal", "");
  localModal.setAttribute("role", "dialog");
  localModal.setAttribute("aria-modal", "true");
  document.body.append(localModal);
  const overLocalModal = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Over local modal" }));
  await settle();
  assert.deepEqual(overLocalModal.replies, ["error"]);
  assert.equal(useApp.getState().dialog, null);
  assert.deepEqual(await shareCacheKeys(), []);
  localModal.remove();

  // 4. Concurrent in-flight write: second share rejects immediately; if a dialog opens mid-write,
  // the first share discards what it wrote and rejects instead of clobbering the new dialog.
  stopNativeShare();
  const gate = Promise.withResolvers<void>();
  const gatedStorage = {
    async open(name: string) {
      await gate.promise;
      return storage.open(name);
    },
  };
  stopNativeShare = installShare({ storage: () => gatedStorage });
  const slow = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "In-flight share" }));
  const concurrent = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Concurrent share" }));
  await settle();
  assert.deepEqual(concurrent.replies, ["error"], "second concurrent share is rejected immediately");
  assert.deepEqual(slow.replies, []);
  await act(async () => { useApp.setState({ dialog: "new-bot" }); });
  gate.resolve();
  await settle();
  await settle();
  assert.deepEqual(slow.replies, ["error"], "share aborts when another dialog opens mid-write");
  assert.equal(useApp.getState().dialog, "new-bot");
  assert.deepEqual(await shareCacheKeys(), [], "aborted mid-write payload is discarded");
});

test("Android Back closes ShareDialog without sending, cleans up cache, never reopens on Forward, and allows a later share", async () => {
  await act(async () => root.render(h(Shell)));
  await settle();
  const draft = chatDraft(alpha, alpha.mainThreadId);
  await act(async () => { draft.setText("Keep this draft"); });
  stopNativeShare = installShare();

  const first = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Cancel via Back" }));
  await settle();
  assert.deepEqual(first.replies, ["ok"]);
  await waitForDialogText(/Cancel via Back/);
  assert.equal(history.state?.view, "overlay");
  assert.equal(history.state?.dialog?.kind, "share");

  // Simulate Android Back button (`webView.goBack()` -> `history.back()`).
  await act(async () => { history.back(); await flush(); });
  await settle();
  assert.equal(useApp.getState().dialog, null, "Back closes the share sheet");
  assert.equal(useApp.getState().selected, "alpha", "Back returns to the chat underneath");
  assert.equal(draft.getSnapshot().text, "Keep this draft");
  assert.equal(commands.length, 0, "Back never sends the share");
  assert.deepEqual(await shareCacheKeys(), [], "cancelled share is removed from Cache Storage");

  // Forward onto the transient share overlay history entry must not reopen the cancelled share.
  await act(async () => { history.forward(); await flush(); });
  await settle();
  assert.equal(useApp.getState().dialog, null, "Forward never reopens a cancelled share");

  // A later share still opens cleanly.
  const next = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Second share after Back" }));
  await settle();
  assert.deepEqual(next.replies, ["ok"]);
  await waitForDialogText(/Second share after Back/);
});

test("Escape, Close button and sign-out cancel cleanly and discard the cached share", async () => {
  await act(async () => root.render(h(Shell)));
  await settle();
  stopNativeShare = installShare();

  // Escape cancellation
  const escAttempt = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Cancel via Escape" }));
  await settle();
  assert.deepEqual(escAttempt.replies, ["ok"]);
  await waitForDialogText(/Cancel via Escape/);
  await key(labeled("Close")!, "Escape");
  await settle();
  assert.equal(useApp.getState().dialog, null);
  assert.equal(commands.length, 0);
  assert.deepEqual(await shareCacheKeys(), []);

  // Close (X) button cancellation
  const closeAttempt = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Cancel via Close" }));
  await settle();
  assert.deepEqual(closeAttempt.replies, ["ok"]);
  await waitForDialogText(/Cancel via Close/);
  await click(labeled("Close"));
  await settle();
  assert.equal(useApp.getState().dialog, null);
  assert.equal(commands.length, 0);
  assert.deepEqual(await shareCacheKeys(), []);

  // Backdrop click cancellation
  const backdropAttempt = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Cancel via Backdrop" }));
  await settle();
  assert.deepEqual(backdropAttempt.replies, ["ok"]);
  await waitForDialogText(/Cancel via Backdrop/);
  const backdrop = document.querySelector(".bot-modal-backdrop");
  assert.ok(backdrop);
  await act(async () => { backdrop.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true })); });
  await settle();
  assert.equal(useApp.getState().dialog, null);
  assert.equal(commands.length, 0);
  assert.deepEqual(await shareCacheKeys(), []);

  // Sign-out while open discards the cached share
  const signOutAttempt = dispatchWebMessage(JSON.stringify({ type: NATIVE_SHARE_TYPE, text: "Discard on sign-out" }));
  await settle();
  assert.deepEqual(signOutAttempt.replies, ["ok"]);
  await waitForDialogText(/Discard on sign-out/);
  await act(async () => { useApp.setState({ auth: "access" }); await flush(); });
  await settle();
  assert.deepEqual(await shareCacheKeys(), [], "signing out clears the cached share");
});

test("Chrome PWA share payload stays compatible and main.tsx wires native share without addJavascriptInterface or permissions", async () => {
  // Verify storeTextShare writes the exact v1 contract readShare expects, and Chrome PWA's own
  // seeded payload still opens in ShareDialog even when UA is Chrome PWA.
  setUserAgent(CHROME_PWA_UA);
  await act(async () => root.render(h(Shell)));
  const stop = installShare();
  const pwaPayload: SharePayload = {
    v: 1,
    id: "7a1d4e2a-3b5c-4d7e-8f90-1a2b3c4d5e6f",
    receivedAt: new Date().toISOString(),
    title: "PWA page",
    text: "Shared via Chrome PWA",
    url: "https://example.com/pwa",
    files: [],
  };
  const cache = await storage.open(SHARE_CACHE);
  await cache.put(shareKey(shareBase(location.href), pwaPayload.id), new Response(JSON.stringify(pwaPayload), { headers: { "content-type": "application/json" } }));
  await act(async () => { useApp.setState({ dialog: { kind: "share", id: pwaPayload.id } }); await flush(); });
  await waitForDialogText(/Shared via Chrome PWA/);
  stop();

  // storeTextShare round-trips cleanly with readShare and rejects oversize text.
  const stored = await storeTextShare(storage, shareBase(location.href), "  Round trip text  ");
  assert.ok(stored);
  const read = await readShare(storage, shareBase(location.href), stored.id);
  assert.equal(read.state, "ready");
  assert.equal(read.payload.text, "Round trip text");
  assert.equal(await storeTextShare(storage, shareBase(location.href), "a".repeat(MAX_SHARE_TEXT + 1)), null);

  // main.tsx calls installNativeAndroidShare() outside the prod/service-worker-only block and uses
  // no addJavascriptInterface or permission prompts.
  const mainSource = await readFile(new URL("../src/main.tsx", import.meta.url), "utf8");
  const nativeShareSource = await readFile(new URL("../src/lib/nativeShare.ts", import.meta.url), "utf8");
  const swGuardIndex = mainSource.indexOf('if ("serviceWorker" in navigator');
  const installIndex = mainSource.indexOf("installNativeAndroidShare(");
  assert.ok(installIndex >= 0 && swGuardIndex > installIndex, "main.tsx installs native share outside the service-worker-only guard");
  assert.doesNotMatch(mainSource + nativeShareSource, /addJavascriptInterface|permissions\.query|requestPermission/i);
});
