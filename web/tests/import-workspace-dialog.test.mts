import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The import dialog, driven end to end: a Hermes preview that ran into the import limit, then the result
// screen Bot by Bot (what came over, what was skipped and why, what failed). Only the gateway is replaced.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const window = domWindow(new Window({ url: "http://import.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "HTMLInputElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "IntersectionObserver", "MutationObserver", "Response", "FormData"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] ?? (globalThis as Record<string, unknown>)[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** What the gateway answers: the preview, then the import result. */
let preview: unknown = null;
let result: unknown = null;
let importStatus = 200;
const calls: Array<{ path: string; body: Record<string, unknown> | null }> = [];
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
  calls.push({ path, body });
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  if (path.startsWith("/api/t3/features")) return json({ features: { agentMcpServers: "supported", agentSessions: "supported" } });
  if (path === "/api/import/workspace/preview") return json({ preview });
  if (path === "/api/import/workspace") return importStatus === 200 ? json(result) : json({ error: "Couldn't import." }, importStatus);
  return json({}, 404);
};

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "import-workspace-dialog-test",
    resolveId: (id) => id.endsWith("virtual:import-workspace") ? "\0import-workspace" : undefined,
    load: (id) => id === "\0import-workspace" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ImportWorkspaceDialog } from ${JSON.stringify(join(src, "components/ImportWorkspaceDialog.tsx"))};
      export { resetT3Features } from ${JSON.stringify(join(src, "lib/t3Extensions.ts"))};` : undefined,
  }],
  ssr: { noExternal: true }, build: { ssr: "virtual:import-workspace", write: false },
});
const directory = await mkdtemp(join(tmpdir(), "import-workspace-test-"));
const file = join(directory, "import-workspace.mjs");
await writeFile(file, entryChunk(bundle).code);
const { createElement: h, act, createRoot, ImportWorkspaceDialog, resetT3Features } = await import(pathToFileURL(file).href);
after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await window.happyDOM.close();
  await rm(directory, { recursive: true });
});

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const dialogText = () => document.body.textContent ?? "";
const button = (label: string) => {
  const found = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label);
  assert.ok(found, `a "${label}" button`);
  return found as HTMLButtonElement;
};
const click = async (element: Element) => act(async () => { (element as HTMLElement).click(); await flush(); });
const summary = (label: string | RegExp) => {
  const found = [...document.querySelectorAll("summary")].find((candidate) => typeof label === "string" ? candidate.textContent?.trim() === label : label.test(candidate.textContent ?? ""));
  assert.ok(found, `a "${label}" summary`);
  return found as HTMLElement;
};
const heading = (level: string) => [...document.querySelectorAll(level)].map((element) => element.textContent?.trim());
const bot = (over: Record<string, unknown>) => ({
  key: "profiles/sena", name: "sena", instructions: "", memory: [], skills: [], color: null,
  skipped: [], skippedMemory: 0, skippedSkills: 0, ...over,
});
const imported = (over: Record<string, unknown>) => ({
  key: "profiles/sena", slug: "sena", name: "sena", instructions: true, memory: 2, skills: 5,
  skippedMemory: 0, skippedSkills: 0, skipped: [], ...over,
});

let root: ReturnType<typeof createRoot> | null = null;
let closed = 0;
const mount = async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(h(ImportWorkspaceDialog, { initialTab: "hermes", onClose: () => { closed += 1; } })); await flush(); });
};
/** Preview, pick, import: the three clicks a person makes. */
const importAll = async () => { await mount(); await click(button("Import")); };

beforeEach(async () => {
  if (root) { const previous = root; root = null; await act(async () => previous.unmount()); }
  document.body.innerHTML = "";
  calls.length = 0;
  closed = 0;
  importStatus = 200;
  preview = null;
  result = null;
  resetT3Features();
});

test("preview: a preview out of budget says so, and each Bot shows what it would bring and what was skipped", async () => {
  preview = {
    source: "hermes", root: "/home/me/.hermes",
    bots: [
      bot({ key: "profiles/alpha", name: "alpha", skipped: [{ path: "profiles/alpha/memories/notes.md", reason: "limit" }], skippedMemory: 1 }),
      bot({ name: "sena", instructions: "You are Sena.", memory: [{ name: "MEMORY.md", text: "Notes." }], skills: [{ name: "weather", text: "Forecast." }] }),
    ],
    skipped: [
      { path: "profiles/alpha/memories/notes.md", reason: "limit" },
      { path: "profiles/alpha/auth.json", reason: "secret" },
    ],
  };
  await mount();
  const text = dialogText();
  assert.match(text, /This preview reached the import limit\. When you import, the limit applies only to the Bots you select\./, "the limit is explained before the picker, not charged to whoever is first");
  assert.match(text, /No content available in this preview/, "an emptied Bot says it has nothing to show");
  assert.match(text, /1 item skipped in this preview/);
  assert.match(text, /Instructions · 1 memory file · 1 skill/, "a Bot with content shows what it brings");
  assert.equal(summary("View 2 skipped items").parentElement?.textContent?.includes("profiles/alpha/auth.json · may hold secrets, never read (use the Vault)"), true, "every skipped file is listed with its reason");
  assert.equal(summary("View 2 skipped items").parentElement?.textContent?.includes("profiles/alpha/memories/notes.md · over the import limit"), true);
});

test("result: a clean import says so, moves focus to it and sends the picked keys", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [imported({})], notImported: [], failed: [], skipped: [] };
  await importAll();
  assert.deepEqual(calls.find((call) => call.path === "/api/import/workspace")?.body, { source: "hermes", keys: ["profiles/sena"] });
  assert.deepEqual(heading("h3"), ["Import complete"]);
  assert.match(dialogText(), /Instructions imported · 2 memory files imported · 5 skills imported/);
  const title = [...document.querySelectorAll("h3")][0];
  assert.equal(document.activeElement === title, true, "focus follows the result instead of falling back into the page");
  assert.equal(document.querySelectorAll("details").length, 0, "nothing was skipped, so there is nothing to expand");
  assert.equal(document.querySelector('[role="status"]')?.textContent, "1 Bot imported");
});

test("result: what was skipped is counted by kind and listed with the reason behind each file", async () => {
  const skipped = [
    { path: "profiles/sena/skills/heavy/SKILL.md", reason: "too-large" },
    { path: "profiles/sena/skills/late/SKILL.md", reason: "limit" },
    { path: "profiles/sena/skills/other/SKILL.md", reason: "limit" },
    { path: "profiles/sena/memories/huge.md", reason: "too-large" },
    { path: "profiles/sena/memories/credentials.md", reason: "secret" },
    { path: "profiles/sena/memory/photo.png", reason: "unsupported" },
  ];
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [imported({ skills: 48, skipped, skippedSkills: 3, skippedMemory: 1 })], notImported: [], failed: [], skipped };
  await importAll();
  assert.deepEqual(heading("h3"), ["Import completed with skipped items"]);
  assert.match(dialogText(), /Instructions imported · 2 memory files imported · 48 skills imported · 3 skills skipped · 1 memory file skipped · 2 other files skipped/,
    "skipped skills aren't charged to memory, and a secret or an image isn't charged to either");
  const section = summary("View 6 skipped items for sena").parentElement;
  assert.equal(section?.textContent?.includes("profiles/sena/skills/heavy/SKILL.md · too large"), true);
  assert.equal(section?.textContent?.includes("profiles/sena/memories/credentials.md · may hold secrets, never read (use the Vault)"), true);
  assert.equal(document.querySelectorAll('[role="status"]').length, 1);
});

test("result: no Bot imported keeps the reason, and the skips no Bot section shows are not listed twice", async () => {
  const senaSkip = { path: "profiles/sena/SOUL.md", reason: "limit" };
  const otherSkip = { path: "profiles/alpha/skills/one/SKILL.md", reason: "too-large" };
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({})], skipped: [] };
  result = { imported: [], notImported: [{ key: "profiles/sena", name: "sena", reason: "limit", skipped: [senaSkip] }], failed: [], skipped: [senaSkip, otherSkip] };
  await importAll();
  assert.deepEqual(heading("h3"), ["No Bots imported"]);
  const text = dialogText();
  assert.match(text, /Bot not created/);
  assert.match(text, /All available content was skipped because the import limit was reached\./);
  assert.equal(summary("View 1 skipped item for sena").parentElement?.textContent?.includes("profiles/sena/SOUL.md · over the import limit"), true);
  const others = summary("Other skipped items (1)").parentElement;
  assert.equal(others?.textContent?.includes("profiles/alpha/skills/one/SKILL.md"), true, "the item already shown under its Bot is left out");
  assert.equal(others?.textContent?.includes("profiles/sena/SOUL.md"), false);
  assert.equal(document.querySelector('[role="status"]')?.textContent, "No Bots imported · 1 Bot not created");
});

test("result: a Bot that failed is announced as an alert, and one that stayed half written says so", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." }), bot({ key: "profiles/coder", name: "coder" })], skipped: [] };
  result = {
    imported: [imported({})],
    notImported: [],
    failed: [{ key: "profiles/coder", name: "coder", slug: "coder", error: "Couldn't save all files for this Bot." }],
    skipped: [],
  };
  await importAll();
  assert.deepEqual(heading("h3"), ["Import finished with errors"]);
  const alerts = [...document.querySelectorAll('section[role="alert"]')];
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].textContent ?? "", /coder/);
  assert.match(alerts[0].textContent ?? "", /Couldn't save all files for this Bot\./);
  assert.match(alerts[0].textContent ?? "", /The Bot was created as coder, but some of its files are missing\./);
  assert.equal(document.querySelectorAll('[role="status"]').length, 0, "the alert announces it; the count isn't read out a second time");
  assert.match(dialogText(), /2 Bots imported|1 Bot imported · 1 Bot failed/);
});

test("preview: a Bot with skill files says how many come along, and says nothing when none do", async () => {
  preview = {
    source: "hermes", root: "/home/me/.hermes",
    bots: [
      bot({ name: "sena", instructions: "You are Sena.", skills: [{ name: "deploy", files: [{ path: "scripts/run.sh" }] }], skillFiles: 4 }),
      bot({ key: "profiles/plain", name: "plain", instructions: "You are Plain.", skills: [{ name: "weather" }] }),
    ],
    skipped: [],
  };
  await mount();
  const text = dialogText();
  assert.match(text, /Instructions · No memory files · 1 skill · 4 skill files/, "the support files a skill brings are counted");
  const plainRow = [...document.querySelectorAll("label")].find((label) => label.textContent?.includes("plain"));
  assert.equal(plainRow?.textContent?.includes("Instructions · No memory files · 1 skill"), true, "a Bot without skill files keeps the row it had");
  assert.equal(plainRow?.textContent?.includes("skill file"), false);
  assert.doesNotMatch(text, /0 skill files/);
  assert.equal(document.querySelectorAll("details").length, 0, "nothing was skipped");
});

test("result: skill files imported and skipped are told apart from skills and other files", async () => {
  const skipped = [
    { path: "profiles/sena/skills/a/SKILL.md", reason: "too-large" },
    { path: "profiles/sena/skills/b/SKILL.md", reason: "limit" },
    { path: "profiles/sena/skills/deploy/scripts/huge.sh", reason: "limit" },
    { path: "profiles/sena/skills/deploy/scripts/photo.png", reason: "unsupported" },
  ];
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [imported({ skillFiles: 12, skippedSkillFiles: 1, skipped, skippedSkills: 2 })], notImported: [], failed: [], skipped };
  await importAll();
  assert.match(dialogText(), /Instructions imported · 2 memory files imported · 5 skills imported · 12 skill files imported · 2 skills skipped · 1 skill file skipped · 1 other file skipped/,
    "an unsupported file is not charged to skill files, and no count is invented for a Bot without them");
  assert.equal(summary("View 4 skipped items for sena").parentElement?.textContent?.includes("profiles/sena/skills/deploy/scripts/huge.sh · over the import limit"), true);
});

test("result: a Bot with no skill files keeps the summary it had", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [imported({})], notImported: [], failed: [], skipped: [] };
  await importAll();
  const section = [...document.querySelectorAll("section")].find((candidate) => candidate.textContent?.includes("Instructions imported"));
  assert.equal(section?.textContent?.includes("Instructions imported · 2 memory files imported · 5 skills imported"), true);
  assert.equal(section?.textContent?.includes("skill file"), false, "no skill file line is invented for a Bot without them");
});

test("result: Close closes the dialog", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
  result = { imported: [imported({})], notImported: [], failed: [], skipped: [] };
  await importAll();
  await click(button("Close"));
  assert.equal(closed, 1);
});

test("truncated skips: an empty per-Bot list never prints 'Only the first 0' or '0+'", async () => {
  const retained = [
    { path: "profiles/alpha/memory/photo-1.png", reason: "unsupported" },
    { path: "profiles/alpha/memory/photo-2.png", reason: "unsupported" },
  ];
  preview = {
    source: "hermes", root: "/home/me/.hermes",
    bots: [
      bot({ key: "profiles/alpha", name: "alpha", instructions: "Alpha.", skipped: retained, skippedTruncated: true }),
      bot({ key: "profiles/sena", name: "sena", skipped: [], skippedTruncated: true, skippedSkills: 3 }),
    ],
    skipped: retained,
    skippedTruncated: true,
  };
  await mount();
  const previewText = dialogText();
  assert.match(previewText, /2\+ items skipped in this preview/);
  assert.match(previewText, /More items were skipped than can be listed\./);
  assert.doesNotMatch(previewText, /0\+/);

  result = {
    imported: [
      imported({ key: "profiles/alpha", slug: "alpha", name: "alpha", skipped: retained, skippedTruncated: true }),
      imported({ key: "profiles/beta", slug: "beta", name: "beta", skipped: [], skippedSkills: 2, skippedTruncated: true }),
    ],
    notImported: [{ key: "profiles/sena", name: "sena", reason: "limit", skipped: [], skippedTruncated: true }],
    failed: [],
    skipped: retained,
    skippedTruncated: true,
  };
  await click(button("Import"));
  const doneText = dialogText();
  assert.match(doneText, /Only the first 2 are listed\./);
  assert.match(doneText, /More items were skipped than can be listed\./);
  assert.doesNotMatch(doneText, /Only the first 0/);
});
