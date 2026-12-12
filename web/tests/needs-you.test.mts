import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The sidebar's Needs you entry and the Work page's filters, keyboard and inline answers, with the real
// store and React DOM. Rows come straight through the WorkRows context; only the T3 transport is mocked.
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://needs-you.test", width: 1280, height: 800 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "PointerEvent", "KeyboardEvent", "localStorage", "location", "requestAnimationFrame", "cancelAnimationFrame", "MutationObserver", "IntersectionObserver", "ResizeObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
window.HTMLElement.prototype.getClientRects = () => [{ width: 32, height: 32 }] as unknown as DOMRectList;
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "needs-you-test-entry", resolveId: (id) => id.endsWith("virtual:needs-you") ? "\0needs-you" : undefined,
    load: (id) => id === "\0needs-you" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { Sidebar } from ${JSON.stringify(`${src}components/Sidebar.tsx`)};
      export { WorkPage } from ${JSON.stringify(`${src}components/Work.tsx`)};
      export { WorkRows } from ${JSON.stringify(`${src}components/useWorkOverview.ts`)};
      export { useApp } from ${JSON.stringify(`${src}store.ts`)};
      export { t3 } from ${JSON.stringify(`${src}lib/t3.ts`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:needs-you", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const dir = await mkdtemp(join(tmpdir(), "bot-needs-you-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, Sidebar, WorkPage, WorkRows, useApp, t3 } = await import(pathToFileURL(file).href);
after(async () => { for (const c of channels) { c.port1.close(); c.port2.close(); } await window.happyDOM.close(); await rm(dir, { recursive: true, force: true }); });

const now = new Date().toISOString();
const bot = { slug: "lab", name: "Lab", projectId: "project", mainThreadId: "main", shape: "blob", color: "blue", createdAt: "2026-01-01", workspaceRoot: "/fixture" };
const approvalItem = (threadId) => ({ id: `${threadId}-item`, threadId, runId: "run", ordinal: 1, status: "waiting", title: "Delete the build folder", type: "approval_request", requestKind: "command", requestId: `${threadId}-request`, startedAt: null, completedAt: null, updatedAt: now, parentItemId: null });
const pending = (threadId) => ({ id: `${threadId}-request`, kind: "command", status: "pending", responseCapability: { type: "live", providerSessionId: "s" } });
const needs = (id) => ({ id, bot, title: `Ask ${id}`, inApp: true, group: "needs", status: "Needs you", request: { kind: "inline", id: `${id}-request` }, at: now });
const rows = [
  needs("child"),
  needs("other"),
  { id: "broke", bot, title: "Broken run", inApp: true, group: "needs", status: "Failed", request: null, at: now },
  { id: "busy", bot, title: "Busy run", inApp: true, group: "working", status: "Working", at: now },
  { id: "fine", bot, title: "Finished run", inApp: true, group: "done", status: "Completed", at: now },
];

let root, host, calls;
beforeEach(() => {
  calls = [];
  t3.call = async (tag, payload) => { calls.push({ tag, payload }); return { sequence: 1 }; };
  t3.dispatch = async (command) => { calls.push({ tag: "dispatch", payload: command }); return { sequence: 1 }; };
  t3.stream = () => ({ cancel() {}, live: () => true, done: new Promise(() => {}) });
  useApp.setState({ bots: { lab: bot }, threads: {}, threadData: {
    child: { loaded: true, runs: {}, subagents: {}, items: { "child-item": approvalItem("child") }, requests: { "child-request": pending("child") } },
    other: { loaded: true, runs: {}, subagents: {}, items: { "other-item": approvalItem("other") }, requests: { "other-request": pending("other") } },
  }, settings: { sections: [] }, sidebarCompact: false, selected: null, page: null, dialog: null, toast: null, tasks: [], quietRuns: {}, previews: {}, historicalBots: {}, archivedThreads: {} });
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const render = (component, props, value) => act(async () => root.render(h(WorkRows.Provider, { value }, h(component, props))));
const button = (name) => [...document.querySelectorAll("button")].find((el) => el.textContent.trim() === name || el.getAttribute("aria-label") === name);
const click = async (el) => { assert.ok(el, "control exists"); await act(async () => el.click()); };
const key = (k) => act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });

test("the sidebar shows Needs you with the live count only while something waits, and opens Work", async () => {
  await render(Sidebar, { wide: false }, rows);
  const work = button("Work");
  assert.match(work.textContent, /Needs you · 3/);
  assert.ok(work.getAttribute("aria-description")?.includes("3"));
  assert.equal(button("Needs you, 3"), undefined);
  await click(work);
  assert.equal(useApp.getState().page, "work");

  await render(Sidebar, { wide: false }, rows.filter((row) => row.group !== "needs"));
  assert.equal(button("Needs you, 0"), undefined);
  assert.ok(!host.textContent.includes("Needs you"), "no empty banner");

  await act(async () => useApp.setState({ sidebarCompact: true }));
  await render(Sidebar, { wide: false }, rows);
  assert.equal(button("Needs you, 3"), undefined, "compact mode folds the pill into the Work badge");
  assert.equal(button("Work").textContent.trim(), "3");
});

test("Work filters by group with counts, and j/k move between rows", async () => {
  await render(WorkPage, {}, rows);
  const pills = [...document.querySelectorAll("[aria-label=Show] button")].map((el) => [el.textContent.replace(/\s+/g, " ").trim(), el.getAttribute("aria-pressed")]);
  assert.deepEqual(pills, [["All 5", "true"], ["Needs you 3", "false"], ["Working 1", "false"], ["Done 1", "false"]]);
  const titles = () => [...document.querySelectorAll("[data-work-row]")].map((el) => el.querySelector(".break-words")?.textContent);
  assert.deepEqual(titles(), ["Ask child", "Ask other", "Broken run", "Busy run", "Finished run"]);

  await click(button("Working 1"));
  assert.deepEqual(titles(), ["Busy run"]);
  await click(button("Needs you 3"));
  assert.deepEqual(titles(), ["Ask child", "Ask other", "Broken run"]);

  await key("j");
  assert.equal(document.activeElement, document.querySelectorAll("[data-work-row]")[0]);
  await key("ArrowDown"); await key("j");
  assert.equal(document.activeElement, document.querySelectorAll("[data-work-row]")[2]);
  await key("j");
  assert.equal(document.activeElement, document.querySelectorAll("[data-work-row]")[2], "stops at the last row");
  await key("k");
  assert.equal(document.activeElement, document.querySelectorAll("[data-work-row]")[1]);
  await act(async () => (document.activeElement as HTMLElement).click());
  assert.equal(useApp.getState().selectedThreadId, "other", "Enter on a focused row opens its chat");

  await render(WorkPage, {}, rows.filter((row) => row.group !== "needs"));
  await click(button("Needs you 0"));
  assert.match(host.textContent, /Nothing needs you\./);
});

test("approvals are answered inline from the inbox", async () => {
  await render(WorkPage, {}, rows);
  const cards = [...document.querySelectorAll("li")].filter((li) => li.textContent.includes("Delete the build folder"));
  assert.equal(cards.length, 2, "each waiting thread shows its own card");
  await click([...cards[0].querySelectorAll("button")].find((el) => el.textContent.trim() === "Allow once"));
  await click([...cards[1].querySelectorAll("button")].find((el) => el.textContent.trim() === "Deny"));
  const answers = calls.filter((c) => c.tag === "dispatch" && c.payload.type === "runtime-request.respond").map((c) => [c.payload.threadId, c.payload.requestId, c.payload.decision]);
  assert.deepEqual(answers, [["child", "child-request", "accept"], ["other", "other-request", "decline"]]);
  assert.equal(useApp.getState().page, null, "answering does not leave the inbox");
});
