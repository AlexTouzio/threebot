import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The real StopAllButton, store and double-Esc hook; only the RPC transport is scripted.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://double-esc.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "double-esc-test",
    resolveId: (id) => id.endsWith("virtual:double-esc") ? "\0double-esc" : undefined,
    load: (id) => id === "\0double-esc" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { StopAllButton } from ${JSON.stringify(`${src}components/RunControls.tsx`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};
      export { createDoubleEsc, hasOpenOverlay, isStopEscape, DOUBLE_ESC_WINDOW_MS } from ${JSON.stringify(`${src}lib/doubleEsc.ts`)};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:double-esc", write: false },
});
const entry = entryChunk(bundle);
const directory = await mkdtemp(join(tmpdir(), "bot-double-esc-"));
const filename = join(directory, "components.mjs");
await writeFile(filename, entry.code);
const {
  act, createElement: h, createRoot, StopAllButton, useApp, t3,
  createDoubleEsc, hasOpenOverlay, isStopEscape, DOUBLE_ESC_WINDOW_MS,
} = await import(pathToFileURL(filename).href);

const bot = { slug: "example", name: "Example", mainThreadId: "main", color: "teal", shape: "sphere", projectId: null };
const otherThread = "side";
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
let commands: Record<string, unknown>[];
let rejectStop: boolean;

beforeEach(() => {
  commands = [];
  rejectStop = false;
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
  useApp.setState({
    bots: { [bot.slug]: bot },
    threads: {
      [bot.mainThreadId]: { id: bot.mainThreadId, status: "running", activeRunId: "run-main" },
      [otherThread]: { id: otherThread, status: "running", activeRunId: "run-side" },
    },
    threadData: {},
  });
  t3.stream = () => ({ cancel() {}, done: Promise.resolve(), live: () => true });
  t3.call = async () => ({});
  t3.dispatch = async (command: Record<string, unknown>) => {
    commands.push(command);
    if (rejectStop) throw new Error("transport unavailable");
    return { sequence: 1 };
  };
  globalThis.fetch = async () => Response.json({});
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

const render = (threadId = bot.mainThreadId, working = true) => act(async () => {
  useApp.setState((state) => ({ threads: { ...state.threads, [threadId]: { ...state.threads[threadId], status: working ? "running" : "idle", activeRunId: working ? `run-${threadId}` : null } } }));
  root.render(h(StopAllButton, { threadId, working }));
});
const hint = () => host.querySelector(".composer-stop-hint");
const press = async (init: Record<string, unknown> = {}) => act(async () => {
  window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", cancelable: true, ...init }));
});
const stops = () => commands.filter((command) => command.type === "thread.stop");

test("the first Esc arms a quiet hint and the second stops the visible thread", async () => {
  await render();
  await press();
  assert.match(hint()?.textContent ?? "", /Press Esc again to stop/);
  assert.equal(hint()?.getAttribute("role"), "status");
  assert.equal(hint()?.getAttribute("aria-live"), "polite");
  assert.equal(stops().length, 0, "the first Esc never stops");

  await press();
  assert.equal(hint() === null, true, "the second Esc clears the hint");
  assert.equal(stops().length, 1);
  assert.equal(stops()[0].threadId, bot.mainThreadId);
  assert.equal(stops()[0].stopDelegatedTasks, true);
  assert.equal(typeof stops()[0].commandId, "string");
});

test("Esc used by an IME, a held key, or another handler never arms Stop", async () => {
  await render();
  await press({ repeat: true });
  assert.equal(hint() === null, true);

  const composing = new window.KeyboardEvent("keydown", { key: "Escape", cancelable: true });
  Object.defineProperty(composing, "isComposing", { value: true });
  await act(async () => window.dispatchEvent(composing));
  assert.equal(hint() === null, true);

  const used = new window.KeyboardEvent("keydown", { key: "Escape", cancelable: true });
  used.preventDefault();
  await act(async () => window.dispatchEvent(used));
  assert.equal(hint() === null, true);

  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.append(dialog);
  await press();
  assert.equal(hint() === null, true, "an open dialog owns Escape");
  dialog.remove();

  const menu = document.createElement("div");
  menu.setAttribute("role", "listbox");
  document.body.append(menu);
  await press();
  assert.equal(hint() === null, true, "the mention list owns Escape");
  menu.setAttribute("data-popover", "");
  menu.removeAttribute("role");
  await press();
  assert.equal(hint() === null, true, "an open popover owns Escape");
  menu.remove();

  await press();
  assert.match(hint()?.textContent ?? "", /Press Esc again/);
  assert.equal(stops().length, 0);
});

test("Escape in the docked browser address bar never stops chat, even after an armed Escape", async () => {
  await render();
  const dock = document.createElement("div");
  dock.className = "computer-dock";
  const address = document.createElement("input");
  dock.append(address);
  document.body.append(dock);
  try {
    await press();
    assert.ok(hint(), "the dock does not take Escape away from chat");
    address.focus();
    for (let i = 0; i < 2; i++) await act(async () => {
      address.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    assert.equal(hint() === null, true);
    assert.equal(stops().length, 0);
  } finally { dock.remove(); }
});

test("an overlay opened between two Escs disarms and closes first", async () => {
  await render();
  await press();
  assert.ok(hint());
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.append(dialog);
  await press();
  assert.equal(hint() === null, true, "the dialog consumed the second Esc");
  assert.equal(stops().length, 0);
  dialog.remove();
  await press();
  assert.match(hint()?.textContent ?? "", /Press Esc again/, "the next Esc starts a new window");
  assert.equal(stops().length, 0);
});

test("a finished run disarms Stop", async () => {
  await render();
  await press();
  assert.ok(hint());
  await render(bot.mainThreadId, false);
  assert.equal(hint() === null, true);
  await press();
  assert.equal(hint() === null, true);
  assert.equal(stops().length, 0);
});

test("another thread starts unarmed and only it stops", async () => {
  await render();
  await press();
  assert.ok(hint());
  await render(otherThread, true);
  assert.equal(hint() === null, true);
  await press();
  assert.match(hint()?.textContent ?? "", /Press Esc again/);
  assert.equal(stops().length, 0);
  await press();
  assert.equal(stops().length, 1);
  assert.equal(stops()[0].threadId, otherThread);
});

test("blur and an outside press clear the armed window", async () => {
  await render();
  await press();
  assert.ok(hint());
  await act(async () => window.dispatchEvent(new window.Event("blur")));
  assert.equal(hint() === null, true);
  await press();
  assert.equal(stops().length, 0, "a second Esc after blur starts over");
  await act(async () => host.dispatchEvent(new window.Event("pointerdown", { bubbles: true })));
  assert.equal(hint() === null, true);
});

test("only the innermost running composer stops", async () => {
  await act(async () => root.render([
    h(StopAllButton, { key: "main", threadId: bot.mainThreadId, working: true }),
    h(StopAllButton, { key: "side", threadId: otherThread, working: true }),
  ]));
  await press();
  await press();
  assert.equal(stops().length, 1);
  assert.equal(stops()[0].threadId, otherThread);
});

test("the armed window expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await render();
    await press();
    assert.ok(hint());
    await act(async () => t.mock.timers.tick(DOUBLE_ESC_WINDOW_MS + 1));
    assert.equal(hint() === null, true);
    await press();
    assert.match(hint()?.textContent ?? "", /Press Esc again/, "a late Esc arms a new window");
    assert.equal(stops().length, 0);
  } finally {
    t.mock.timers.reset();
  }
});

test("a failed stop uses the same error feedback as the Stop button", async () => {
  rejectStop = true;
  await render();
  await press();
  await press();
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  assert.equal(stops().length, 1);
  assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /Couldn't confirm this change/);
  assert.match(host.querySelector('[role="alert"] button')?.textContent ?? "", /Retry/);
});

test("the pure press rules keep holding keys, IME input and overlays away from Stop", () => {
  assert.equal(isStopEscape({ key: "Escape" }), true);
  assert.equal(isStopEscape({ key: "Escape", repeat: true }), false);
  assert.equal(isStopEscape({ key: "Escape", isComposing: true }), false);
  assert.equal(isStopEscape({ key: "Escape", defaultPrevented: true }), false);
  assert.equal(isStopEscape({ key: "Enter" }), false);

  const machine = createDoubleEsc(500);
  assert.equal(machine.press({ at: 1_000, running: false }), "idle");
  assert.equal(machine.press({ at: 1_000, running: true, blocked: true }), "idle");
  assert.equal(machine.press({ at: 1_000, running: true }), "armed");
  assert.equal(machine.press({ at: 1_501, running: true }), "armed", "outside the window starts over");
  machine.reset();
  assert.equal(machine.press({ at: 2_000, running: true }), "armed");
  assert.equal(machine.press({ at: 2_400, running: true }), "stop");
  assert.equal(machine.press({ at: 2_401, running: true }), "armed", "a stop consumes the window");

  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.append(dialog);
  assert.equal(hasOpenOverlay(document), true);
  dialog.remove();
  const menu = document.createElement("div");
  menu.setAttribute("data-popover", "");
  document.body.append(menu);
  assert.equal(hasOpenOverlay(document), true);
  menu.remove();
  assert.equal(hasOpenOverlay(document), false);
});
