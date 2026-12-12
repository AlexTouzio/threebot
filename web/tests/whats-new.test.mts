import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const win = domWindow(new Window({ url: "http://whats-new.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "Event", "KeyboardEvent", "Node", "getComputedStyle"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: win[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "whats-new-test",
    resolveId: (id) => id.endsWith("virtual:whats-new") ? "\0whats-new" : undefined,
    load: (id) => id === "\0whats-new" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { watchSystem } from ${JSON.stringify(join(src, "components/updates.ts"))};
      export { api } from ${JSON.stringify(join(src, "lib/api.ts"))};
      export * from ${JSON.stringify(join(src, "components/WhatsNewDialog.tsx"))};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:whats-new", write: false },
});

const dir = await mkdtemp(join(tmpdir(), "whats-new-test-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const mod = await import(pathToFileURL(file).href);
const {
  createElement: h,
  act,
  createRoot,
  WhatsNewDialog,
  WhatsNewModal,
  WHATS_NEW_STORAGE_KEY,
  compareAppVersions,
  isNewerVersion,
  normalizeVersion,
  readLastSeenVersion,
  writeLastSeenVersion,
  whatsNewOnLaunch,
} = mod;

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await win.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  localStorage.clear();
});

test("system consumers share one poll and ignore responses from an earlier login", async t => {
  const reads = [];
  t.mock.method(mod.api, "system", () => new Promise(resolve => reads.push(resolve)));
  const seen = [];
  const record = info => seen.push(info.version);
  const a = mod.watchSystem(record), b = mod.watchSystem(info => record(info));
  assert.equal(reads.length, 1);
  a(); b();
  const c = mod.watchSystem(record);
  try {
    assert.equal(reads.length, 2);
    reads[0]({ version: "old" });
    reads[1]({ version: "current" });
    await new Promise(resolve => setImmediate(resolve));
    const d = mod.watchSystem(info => record(info));
    d();
    assert.deepEqual(seen, ["current", "current"]);
    assert.equal(reads.length, 2);
  } finally { c(); }
});

const RELEASE_020 = {
  version: "0.2.0",
  url: "https://github.com/swk-tools/threebot/releases/tag/v0.2.0",
  publishedAt: "2026-12-09T12:00:00Z",
  notes: `**v0.2.0** · 3 changes from 2 contributors

- **Context ring.** See context window usage and compact in one click.
- **Request receipts.** Resolved approvals collapse to one tidy line.

### Plus 1 more improvement.

<details>
<summary>Full changelog</summary>

## What's Changed
* High-craft UX components by @RokaSwK in https://github.com/swk-tools/threebot/pull/300

</details>
`,
};

async function render(node: unknown) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  return {
    container,
    rerender: async (next: unknown) => {
      await act(async () => { root.render(next); });
    },
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

test("semver comparison and localStorage version helpers handle upgrades, equal versions, prereleases, and downgrades", () => {
  assert.equal(normalizeVersion("v0.2.0"), "0.2.0");
  assert.equal(normalizeVersion("not-a-version"), null);

  assert.ok(compareAppVersions("0.2.0", "0.1.40") > 0);
  assert.ok(compareAppVersions("0.10.0", "0.2.0") > 0);
  assert.ok(compareAppVersions("0.2.0", "0.2.0-rc.1") > 0);
  assert.equal(compareAppVersions("v0.2.0", "0.2.0"), 0);
  assert.ok(compareAppVersions("0.1.40", "0.2.0") < 0);
  assert.equal(compareAppVersions("bad", "0.2.0"), null);

  assert.equal(isNewerVersion("0.2.0", "0.1.40"), true);
  assert.equal(isNewerVersion("0.2.0", "0.2.0"), false);
  assert.equal(isNewerVersion("0.2.0", "0.2.1"), false);
  assert.equal(isNewerVersion("0.2.0", null), true);
  assert.equal(isNewerVersion("0.2.0", null, { showOnFirstRun: false }), false);
  assert.equal(isNewerVersion("0.0.0", null), false);

  assert.equal(readLastSeenVersion(), null);
  assert.equal(writeLastSeenVersion("v0.1.40"), true);
  assert.equal(readLastSeenVersion(), "0.1.40");
});

test("a brand-new install seeds the running version silently; the next upgrade shows What's New once", () => {
  // First launch ever: nothing saved yet, so nothing shows and the running version is remembered.
  assert.equal(localStorage.getItem(WHATS_NEW_STORAGE_KEY), null);
  assert.equal(isNewerVersion("0.1.44", null, { showOnFirstRun: false }), false, "showOnFirstRun: false");
  assert.equal(whatsNewOnLaunch("v0.1.44"), "seeded");
  assert.equal(localStorage.getItem(WHATS_NEW_STORAGE_KEY), "0.1.44");
  // Relaunching the same version stays quiet.
  assert.equal(whatsNewOnLaunch("0.1.44"), "none");
  // Upgrading shows it; the host saves the new version once shown, so the launch after is quiet again.
  assert.equal(whatsNewOnLaunch("0.1.45"), "show");
  assert.equal(localStorage.getItem(WHATS_NEW_STORAGE_KEY), "0.1.44", "not saved until shown");
  writeLastSeenVersion("0.1.45");
  assert.equal(whatsNewOnLaunch("0.1.45"), "none");
  // A downgrade, a development build, or no version at all shows nothing and saves nothing.
  assert.equal(whatsNewOnLaunch("0.1.40"), "none");
  localStorage.clear();
  assert.equal(whatsNewOnLaunch("0.0.0"), "none");
  assert.equal(whatsNewOnLaunch(null), "none");
  assert.equal(localStorage.getItem(WHATS_NEW_STORAGE_KEY), null);
  // Storage that refuses writes never shows it either.
  const refusing = { getItem: () => null, setItem: () => { throw new Error("quota"); } };
  assert.equal(whatsNewOnLaunch("0.1.44", refusing), "none");
});

test("WhatsNewDialog has no floating badge and opens the changelog only on request", async () => {
  // A fresh install and an upgrade alike: nothing pops up over the composer.
  localStorage.setItem(WHATS_NEW_STORAGE_KEY, "0.1.40");
  let open = false;
  const props = () => ({ release: RELEASE_020, open, onOpenChange: (next: boolean) => { open = next; } });
  const view = await render(h(WhatsNewDialog, props()));
  try {
    assert.equal(document.body.querySelector("[data-whats-new-badge]"), null, "no corner badge");
    assert.equal(document.body.querySelector("[data-whats-new-modal]"), null);

    // The account menu's What's new (or Settings → Updates) opens it.
    open = true;
    await view.rerender(h(WhatsNewDialog, props()));
    const dialog = document.body.querySelector("[role='dialog']");
    assert.ok(dialog);
    assert.match(dialog.textContent ?? "", /What's new in v0\.2\.0/);
    assert.match(document.body.querySelector("[data-whats-new-modal]")!.textContent ?? "", /Context ring\./);

    await act(async () => { document.body.querySelector<HTMLButtonElement>("[data-whats-new-close]")!.click(); });
    assert.equal(open, false, "Got it closes it");
    await view.rerender(h(WhatsNewDialog, props()));
    assert.equal(document.body.querySelector("[data-whats-new-modal]"), null);
  } finally {
    await view.unmount();
  }
});

test("WhatsNewModal uses constrained desktop width, scrollable body, and auto-opens changelog when highlights are missing", async () => {
  const curated = await render(
    h(WhatsNewModal, {
      release: RELEASE_020,
      onClose: () => {},
    }),
  );
  try {
    const dialog = document.body.querySelector("[role='dialog']");
    assert.ok(dialog);
    assert.ok(dialog.classList.contains("whats-new-modal"));
    assert.ok(dialog.classList.contains("max-w-[560px]"));
    assert.ok(dialog.classList.contains("w-[min(560px,calc(100vw-32px))]"));
    assert.ok(dialog.classList.contains("overflow-y-hidden"));
    const body = dialog.querySelector("[data-whats-new-modal]");
    assert.ok(body?.classList.contains("dialog-body"), "body uses scrollable dialog-body container");
    const details = dialog.querySelector("details.release-changelog");
    assert.ok(details);
    assert.equal(details.hasAttribute("open"), false, "changelog starts collapsed when curated highlights exist");
  } finally {
    await curated.unmount();
  }

  const githubOnly = {
    version: "0.1.40",
    url: "https://github.com/swk-tools/threebot/releases/tag/v0.1.40",
    publishedAt: "2026-12-01T12:00:00Z",
    notes: "## What's Changed\n* Fix sidebar focus by @RokaSwK in https://github.com/swk-tools/threebot/pull/200\n",
  };
  const fallback = await render(
    h(WhatsNewModal, {
      release: githubOnly,
      onClose: () => {},
    }),
  );
  try {
    const details = document.body.querySelector("details.release-changelog");
    assert.ok(details);
    assert.equal(details.hasAttribute("open"), true, "changelog auto-opens when highlights are absent");
    assert.match(details.textContent ?? "", /Fix sidebar focus/);
  } finally {
    await fallback.unmount();
  }

  // Ensure mobile-settings.css keeps its default modal max-width inside @layer components so Tailwind max-w-* utilities win.
  const css = await readFile(new URL("../src/mobile-settings.css", import.meta.url), "utf8");
  assert.match(css, /@layer components\s*\{\s*\.bot-modal-backdrop > \[data-bot-modal\]\s*\{\s*max-width:/);
});
