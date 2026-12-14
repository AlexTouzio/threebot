import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The quiet cards at the foot of the Bot list: the one-time usage stats question (for installs that didn't
// answer it in the first-run wizard) and the GitHub star, never both at once.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://stats-reminder.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "Event", "KeyboardEvent", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** The gateway: telemetry status and the settings file. */
let telemetry: { asked: boolean; blockedBy: string | null; enabled: boolean } = { asked: false, blockedBy: null, enabled: false };
const telemetryPuts: unknown[] = [];
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  if (path.endsWith("/api/telemetry/preview")) {
    return json({ schema: 1, installId: "3f6c2a51-8d1e-4b7a-9c0f-2e5d7a1b4c93", threebot: "0.1.44", os: "linux", installType: "runtime" });
  }
  if (path.endsWith("/api/telemetry") && init?.method === "PUT") {
    const body = JSON.parse(String(init.body));
    telemetryPuts.push(body);
    telemetry = { ...telemetry, asked: true, enabled: body.enabled };
    return json(telemetry);
  }
  if (path.endsWith("/api/telemetry")) return json(telemetry);
  if (path.endsWith("/api/settings")) return json({ sections: [], beta: { projects: false } });
  return new Response("{}", { status: 404 });
};

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "stats-reminder-test",
    resolveId: (id) => id.endsWith("virtual:stats-reminder") ? "\0stats-reminder" : undefined,
    load: (id) => id === "\0stats-reminder" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { SidebarReminders } from ${JSON.stringify(join(src, "components/SidebarReminders.tsx"))};
      export { STATS_ASKED_KEY } from ${JSON.stringify(join(src, "lib/statsReminder.ts"))};
      export { useApp } from ${JSON.stringify(join(src, "store.ts"))};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:stats-reminder", write: false, rollupOptions: { output: { entryFileNames: "stats-reminder.mjs", chunkFileNames: "[name]-[hash].mjs" } } },
});
const directory = await mkdtemp(join(tmpdir(), "stats-reminder-test-"));
for (const output of bundle.output) {
  const outPath = join(directory, output.fileName);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, output.type === "chunk" ? output.code : output.source);
}
const file = join(directory, "stats-reminder.mjs");
const { createElement: h, act, createRoot, SidebarReminders, STATS_ASKED_KEY, useApp } = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

const bot = { slug: "alpha", name: "Alpha", mainThreadId: "t-alpha" };
/** A Bot that has answered: its turn finished and its roster line is the reply. */
const answered = {
  threads: { "t-alpha": { id: "t-alpha", latestRunCompletedAt: "2026-12-06T10:00:00Z" } },
  previews: { "t-alpha": { kind: "text", role: "assistant", text: "Done", at: "2026-12-06T10:00:00Z" } },
};
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

beforeEach(() => {
  localStorage.clear();
  telemetry = { asked: false, blockedBy: null, enabled: false };
  telemetryPuts.length = 0;
  document.body.innerHTML = "";
});

/** Enough real use for the star card (three finished turns), as the app's recorder would have saved it. */
const VALUED = JSON.stringify({ turns: 3, routine: false, last: {} });

/** These tests are about which card shows; the star card's value gate has its own tests (star-reminder). */
async function mount(state: Record<string, unknown>, props: Record<string, unknown> = {}, { value = true }: { value?: boolean } = {}) {
  if (value) localStorage.setItem("bot.valueSignals", VALUED);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    useApp.setState({ settings: { sections: [], beta: { projects: false } }, bots: { alpha: bot }, threads: {}, previews: {}, ...state });
    root.render(h(SidebarReminders, props));
    await flush();
  });
  return {
    root,
    stats: () => document.querySelector(".stats-reminder"),
    star: () => document.querySelector(".star-reminder"),
    unmount: () => act(async () => root.unmount()),
  };
}

test("an unanswered install sees the stats card once a Bot has answered, and never the star card with it", async () => {
  const view = await mount({}, {}, { value: false });
  try {
    assert.equal(view.stats(), null, "no reply yet");
    assert.equal(view.star(), null);
    await act(async () => { useApp.setState(answered); await flush(); });
    assert.ok(view.stats(), "shown after a completed reply");
    assert.match(view.stats()!.textContent ?? "", /Usage stats\?/);
    assert.match(view.stats()!.textContent ?? "", /Only Threebot version, OS, and token counts per model/);
    assert.equal(view.star(), null, "one quiet card at a time");
  } finally { await view.unmount(); }
});

test("inline Preview payload toggle shows sanitized JSON directly in the sidebar card", async () => {
  const view = await mount(answered);
  try {
    const toggle = view.stats()!.querySelector("[data-stats-preview-toggle]") as HTMLButtonElement;
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    await act(async () => { toggle.click(); await flush(); });
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    const pre = view.stats()!.querySelector("pre");
    assert.ok(pre, "JSON preview renders inline");
    assert.match(pre!.textContent ?? "", /"installType": "runtime"/);
    await act(async () => { toggle.click(); await flush(); });
    assert.equal(view.stats()!.querySelector("pre"), null, "toggle hides preview cleanly");
  } finally { await view.unmount(); }
});

test("an install valued by a routine before any reply still gets the stats question first", async () => {
  const view = await mount({});
  try {
    assert.ok(view.stats(), "stats first");
    assert.equal(view.star(), null, "one quiet card at a time");
  } finally { await view.unmount(); }
});

test("Share saves yes, × saves no, and either puts the card away for good", async () => {
  for (const [label, enabled] of [["Share", true], ["No thanks", false]] as const) {
    localStorage.clear();
    telemetry = { asked: false, blockedBy: null, enabled: false };
    telemetryPuts.length = 0;
    const view = await mount(answered);
    try {
      const target = [...view.stats()!.querySelectorAll("button")].find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!;
      await act(async () => { target.click(); await flush(); });
      assert.deepEqual(telemetryPuts, [{ enabled }]);
      assert.equal(view.stats(), null);
      assert.equal(view.star(), null, "the star card doesn't follow it in the same session");
      assert.equal(localStorage.getItem(STATS_ASKED_KEY), "1");
    } finally { await view.unmount(); }
    // Next launch: the gateway (and this browser) remember, so the star card may have its turn.
    const next = await mount(answered);
    try {
      assert.equal(next.stats(), null, `${label}: never asked again`);
      assert.ok(next.star(), "the star card shows instead");
    } finally { await next.unmount(); }
  }
});

test("installs that answered in the first-run wizard, or block stats, never see the stats card", async () => {
  for (const status of [{ asked: true, blockedBy: null, enabled: false }, { asked: false, blockedBy: "DO_NOT_TRACK", enabled: false }]) {
    telemetry = status;
    const view = await mount(answered);
    try {
      assert.equal(view.stats(), null);
      assert.ok(view.star(), "the star card has its turn");
    } finally { await view.unmount(); }
  }
  // The wizard's answer saved only in this browser (the gateway save failed) still counts.
  telemetry = { asked: false, blockedBy: null, enabled: false };
  localStorage.setItem(STATS_ASKED_KEY, "1");
  const local = await mount(answered);
  try { assert.equal(local.stats(), null); } finally { await local.unmount(); }
});

test("after the stats answer, the star card still waits for real value", async () => {
  telemetry = { asked: true, blockedBy: null, enabled: false };
  const view = await mount(answered, {}, { value: false });
  try {
    assert.equal(view.stats(), null);
    assert.equal(view.star(), null, "a first reply isn't enough for the star card");
    await act(async () => { localStorage.setItem("bot.valueSignals", VALUED); window.dispatchEvent(new Event("threebot:value-signals")); await flush(); });
    assert.ok(view.star(), "shown at three finished turns");
    assert.equal(view.stats(), null, "never two cards at once");
  } finally { await view.unmount(); }
});

test("nothing shows while the first-run wizard is open", async () => {
  const view = await mount(answered, { suppressed: true });
  try {
    assert.equal(view.stats(), null);
    assert.equal(view.star(), null);
  } finally { await view.unmount(); }
});

test("Details opens the privacy summary with Share and No thanks", async () => {
  const view = await mount(answered);
  try {
    const details = [...view.stats()!.querySelectorAll("button")].find((b) => b.textContent === "Details")!;
    await act(async () => { details.click(); await flush(); });
    const dialog = document.querySelector('[role="dialog"]')!;
    assert.match(dialog.textContent ?? "", /Never messages, names/);
    assert.ok(dialog.querySelector('a[href="https://github.com/swk-tools/threebot/blob/main/PRIVACY.md"]'));
    const share = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Share")!;
    await act(async () => { share.click(); await flush(); });
    assert.deepEqual(telemetryPuts, [{ enabled: true }]);
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(view.stats(), null);
  } finally { await view.unmount(); }
});
