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
/** The dialog's "Load this Bot's content" asks for one Bot; a test can answer that call by hand. */
let previewAnswer: ((body: Record<string, unknown>) => { status: number; body: unknown }) | null = null;
const calls: Array<{ path: string; body: Record<string, unknown> | null }> = [];
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
  calls.push({ path, body });
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  if (path.startsWith("/api/t3/features")) return json({ features: { agentMcpServers: "supported", agentSessions: "supported" } });
  if (path === "/api/import/workspace/preview") {
    if (previewAnswer) { const answer = previewAnswer(body ?? {}); return json(answer.body, answer.status); }
    return json({ preview });
  }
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
/** A memory row as the gateway sends it: a bounded fragment, never the file. */
const memoryRow = (name: string, preview = "Notes.", over: Record<string, unknown> = {}) => ({
  key: `m_${name}`, name, preview, truncated: false, bytes: preview.length, ...over,
});
/** A skill row: what the dialog shows, never its `SKILL.md`. */
const skillRow = (name: string, over: Record<string, unknown> = {}) => ({
  key: `s_${name}`, name, description: "", supportFileCount: 0, ...over,
});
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
/** Start the dialog over with the same preview, as a second import from the picker would. */
const remount = async () => {
  const previous = root;
  root = null;
  await act(async () => previous!.unmount());
  document.body.innerHTML = "";
  calls.length = 0;
  await mount();
};
/** Preview, pick, import: the three clicks a person makes. */
/** The footer button, whose label counts the Bots picked. */
const importButton = () => {
  const found = [...document.querySelectorAll("button")].find((candidate) => /^Import(ing)?\b/.test(candidate.textContent?.trim() ?? ""));
  assert.ok(found, "the Import button");
  return found as HTMLButtonElement;
};
const importAll = async () => { await mount(); await click(importButton()); };

beforeEach(async () => {
  if (root) { const previous = root; root = null; await act(async () => previous.unmount()); }
  document.body.innerHTML = "";
  calls.length = 0;
  closed = 0;
  importStatus = 200;
  preview = null;
  result = null;
  previewAnswer = null;
  resetT3Features();
});

test("preview: a preview out of budget says so, and each Bot shows what it would bring and what was skipped", async () => {
  preview = {
    source: "hermes", root: "/home/me/.hermes",
    bots: [
      bot({ key: "profiles/alpha", name: "alpha", skipped: [{ path: "profiles/alpha/memories/notes.md", reason: "limit" }], skippedMemory: 1 }),
      bot({ name: "sena", instructions: "You are Sena.", memory: [memoryRow("MEMORY.md")], skills: [skillRow("weather", { description: "Forecast." })] }),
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
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." })], skipped: [] };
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
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ instructions: "You are Sena." }), bot({ key: "profiles/coder", name: "coder", instructions: "You write code." })], skipped: [] };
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
      bot({ name: "sena", instructions: "You are Sena.", skills: [skillRow("deploy", { supportFileCount: 4, files: [{ path: "scripts/run.sh" }] })], skillFiles: 4 }),
      bot({ key: "profiles/plain", name: "plain", instructions: "You are Plain.", skills: [skillRow("weather")] }),
    ],
    skipped: [],
  };
  await mount();
  const text = dialogText();
  assert.match(text, /Instructions · No memory files · 1 skill · 4 skill files/, "the support files a skill brings are counted");
  const plainRow = [...document.querySelectorAll("label")].find((label) => label.textContent?.includes("plain"))?.closest("section");
  assert.equal(plainRow?.textContent?.includes("Instructions · No memory files · 1 skill"), true, "a Bot without skill files keeps the row it had");
  assert.equal([...plainRow?.querySelectorAll("p") ?? []].some((row) => row.textContent?.includes("skill file")), false);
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
  await click(importButton());
  const doneText = dialogText();
  assert.match(doneText, /Only the first 2 are listed\./);
  assert.match(doneText, /More items were skipped than can be listed\./);
  assert.doesNotMatch(doneText, /Only the first 0/);
});

// ---------- PR C: choosing what each Bot brings ----------

/** The section a heading belongs to (Skills, Memory), found by its text. */
const sectionFor = (heading: string) => {
  const found = [...document.querySelectorAll("h4")].find((element) => element.textContent?.includes(heading));
  assert.ok(found, `the ${heading} section`);
  return found.closest("section") as HTMLElement;
};
const sectionButton = (heading: string, label: string) => {
  const found = [...sectionFor(heading).querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
  assert.ok(found, `a "${label}" button in ${heading}`);
  return found as HTMLButtonElement;
};
const rowOf = (text: string) => {
  const found = [...document.querySelectorAll("li")].find((element) => element.textContent?.includes(text));
  assert.ok(found, `the row for ${text}`);
  return found as HTMLElement;
};
const rowCheckbox = (text: string) => {
  const found = rowOf(text).querySelector('input[type="checkbox"]');
  assert.ok(found, `the checkbox of ${text}`);
  return found as HTMLInputElement;
};
const clickCheckbox = async (input: HTMLInputElement) => act(async () => { input.click(); await flush(); });
/** The whole card of one Bot, found by the label that names it. */
const botSection = (name: string) => {
  const found = [...document.querySelectorAll("label")].find((element) => element.textContent?.trim() === name);
  assert.ok(found, `the ${name} card`);
  return found.closest("section") as HTMLElement;
};
const typeInto = async (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await flush();
});
const importBody = () => calls.find((call) => call.path === "/api/import/workspace")?.body;

test("content: a Bot unfolds into skills with descriptions and file counts, and search filters without changing the choice", async () => {
  const skills = Array.from({ length: 12 }, (_, n) => skillRow(`skill-${String(n).padStart(2, "0")}`, {
    description: n === 0 ? "" : `Does thing ${n}.`,
    supportFileCount: n === 1 ? 5 : 0,
  }));
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ name: "sena", instructions: "You are Sena.", skills })], skipped: [] };
  result = { imported: [imported({ skills: 11 })], notImported: [], failed: [], skipped: [] };
  await mount();
  await click(button("Choose content"));
  const text = dialogText();
  assert.match(text, /skill-01/, "every skill is listed");
  assert.match(text, /\+5 files/, "a skill says how many files come beside it");
  assert.match(text, /No description available/, "a skill with no description says so");
  assert.match(text, /Does thing 1\./, "the description of the skill is shown");
  assert.equal(document.querySelectorAll('input[type="search"]').length, 1, "ten skills or more get a search box");
  assert.match(text, /Applies to all items, including filtered items\./, "the section action is explained next to search");

  // Uncheck one skill, then filter it away: the choice survives the filter.
  await clickCheckbox(rowCheckbox("skill-00"));
  const search = document.querySelector('input[type="search"]') as HTMLInputElement;
  await typeInto(search, "skill-11");
  assert.equal(dialogText().includes("skill-00"), false, "the filtered-out skill is not rendered");
  await click(importButton());
  assert.deepEqual(importBody(), {
    source: "hermes", keys: ["profiles/sena"],
    selections: [{ botKey: "profiles/sena", skills: { mode: "all", exclude: ["s_skill-00"] } }],
  }, "the search never changes what is imported");
});

test("content: Clear all, Select all and Restore all content send exactly what was chosen", async () => {
  const skills = [skillRow("alpha", { description: "A." }), skillRow("beta", { description: "B." }), skillRow("gamma", { description: "C." })];
  const memory = [memoryRow("MEMORY.md"), memoryRow("USER.md")];
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ name: "sena", instructions: "You are Sena.", skills, memory })], skipped: [] };
  result = { imported: [imported({ skills: 0, memory: 0, instructions: true })], notImported: [], failed: [], skipped: [] };
  await mount();
  await click(button("Choose content"));

  await click(sectionButton("Skills", "Clear all"));
  assert.match(sectionFor("Skills").textContent ?? "", /0 of 3 skills selected/);
  assert.match(sectionFor("Memory").textContent ?? "", /2 of 2 memory files selected/, "the other section is untouched");
  assert.match(dialogText(), /Custom selection/);
  await click(sectionButton("Skills", "Select all"));
  assert.match(sectionFor("Skills").textContent ?? "", /3 of 3 skills selected/, "selecting all is the default again");
  assert.equal(dialogText().includes("Restore all content"), false, "nothing is customized, so there is nothing to restore");

  // Uncheck one of each kind, then restore: the Bot is back to all content, and nothing is sent for it.
  await clickCheckbox(rowCheckbox("beta"));
  await clickCheckbox(rowCheckbox("USER.md"));
  assert.equal(dialogText().includes("Restore all content"), true, "a customized Bot offers to go back to everything");
  await click(button("Restore all content"));
  assert.equal(dialogText().includes("Restore all content"), false, "there is nothing left to restore");
  assert.match(sectionFor("Skills").textContent ?? "", /3 of 3 skills selected/);
  await click(importButton());
  assert.deepEqual(importBody(), { source: "hermes", keys: ["profiles/sena"] }, "all content is the default: no choice travels");

  // Clearing a section sends `only` with nothing in it, which keeps nothing.
  await remount();
  await click(button("Choose content"));
  await click(sectionButton("Skills", "Clear all"));
  await click(importButton());
  assert.deepEqual(importBody()?.selections, [{ botKey: "profiles/sena", skills: { mode: "only", include: [] } }]);
});

test("content: memory previews open one at a time, show text literally and say when they were cut", async () => {
  const memory = [
    memoryRow("MEMORY.md", "<b>not bold</b> & <script>alert(1)</script>\nsecond line", { truncated: true, bytes: 6400 }),
    memoryRow("USER.md", "Prefers metric units.", { bytes: 21 }),
  ];
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ name: "sena", instructions: "You are Sena.", memory })], skipped: [] };
  await mount();
  await click(button("Choose content"));
  const previewButton = (name: string) => {
    const found = [...rowOf(name).querySelectorAll("button")].find((element) => /Preview|Hide preview/.test(element.textContent?.trim() ?? ""));
    assert.ok(found, `the preview button of ${name}`);
    return found as HTMLButtonElement;
  };
  await click(previewButton("MEMORY.md"));
  assert.equal(rowOf("MEMORY.md").textContent?.includes("<b>not bold</b> & <script>alert(1)</script>"), true, "the fragment is text, not markup");
  assert.equal(document.querySelector("script") === null, true, "no markup is executed");
  assert.equal(rowOf("MEMORY.md").querySelector("b") === null, true, "no tag from the file is rendered");
  assert.match(dialogText(), /Preview truncated \(.* of 6\.3 KB\)\. The full file will be imported from disk\./);
  assert.equal(previewButton("MEMORY.md").getAttribute("aria-expanded"), "true");

  // One at a time: opening the second row closes the first.
  await click(previewButton("USER.md"));
  assert.equal(dialogText().includes("<b>not bold</b>"), false, "the first preview is closed");
  assert.match(dialogText(), /Prefers metric units\./);
  assert.equal(previewButton("USER.md").getAttribute("aria-expanded"), "true");
  assert.equal(previewButton("MEMORY.md").getAttribute("aria-expanded"), "false");
});

test("incomplete: Load this Bot's content reads one Bot alone, keeps the other choices, and retries after an error", async () => {
  const root = "/home/me/.hermes";
  const partial = { source: "hermes", root, bots: [
    bot({ key: "profiles/alpha", name: "alpha", instructions: "Alpha.", incomplete: { skills: true }, skills: [skillRow("alpha-one")] }),
    bot({ key: "profiles/sena", name: "sena", instructions: "You are Sena.", memory: [memoryRow("MEMORY.md")], skills: [skillRow("sena-one"), skillRow("sena-two")] }),
  ], skipped: [] };
  preview = partial;
  let attempts = 0;
  previewAnswer = (body) => {
    if (!body.keys) return { status: 200, body: { preview: partial } };
    attempts += 1;
    if (attempts === 1) return { status: 500, body: { error: "Couldn't read that folder." } };
    return { status: 200, body: { preview: { source: "hermes", root, bots: [
      bot({ key: "profiles/alpha", name: "alpha", instructions: "Alpha.", skills: [skillRow("alpha-one"), skillRow("alpha-two", { supportFileCount: 3 })] }),
    ], skipped: [] } } };
  };
  result = { imported: [imported({ key: "profiles/alpha", name: "alpha", instructions: true, memory: 0, skills: 2 }), imported({ key: "profiles/sena", slug: "sena", name: "sena", skills: 1 })], notImported: [], failed: [], skipped: [] };
  await mount();

  // A choice made on the complete Bot stays while the incomplete one is read.
  await click(button("Choose content"));
  await click(sectionButton("Skills", "Clear all"));
  assert.match(sectionFor("Skills").textContent ?? "", /0 of 2 skills selected/);
  assert.match(dialogText(), /Custom selection/);

  // The incomplete Bot is offered as a load, and the warning says what it means.
  assert.match(dialogText(), /This preview is incomplete\. Importing all content may include items not shown here\./);
  const load = [...document.querySelectorAll("button")].find((element) => element.textContent?.includes("Load this Bot's content"));
  assert.ok(load, "the incomplete Bot offers to load its content");
  await click(load);
  const alert = document.querySelector('[role="alert"]');
  assert.ok(alert, "a failed load is announced");
  assert.match(alert.textContent ?? "", /Couldn't read that folder\./);
  await click([...alert.querySelectorAll("button")].find((element) => element.textContent?.trim() === "Try again") as HTMLButtonElement);
  assert.match(sectionFor("Skills").textContent ?? "", /2 of 2 skills selected/, "the Bot's row now shows all of its skills");
  assert.equal(dialogText().includes("This preview is incomplete"), false, "read alone, its preview is complete");

  // The other Bot's choice survived, and only that one choice travels.
  await click(importButton());
  const sent = importBody();
  assert.deepEqual(sent?.keys, ["profiles/alpha", "profiles/sena"]);
  assert.deepEqual(sent?.selections, [{ botKey: "profiles/sena", skills: { mode: "only", include: [] } }]);
});

test("nothing selected: instructions keep a Bot, a Bot without them holds Import until it's unchecked", async () => {
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [
    bot({ key: "profiles/voice", name: "voice", instructions: "You are Voice.", memory: [memoryRow("MEMORY.md")], skills: [skillRow("weather")] }),
    bot({ key: "profiles/bare", name: "bare", memory: [memoryRow("Bare.md")], skills: [skillRow("plain")] }),
  ], skipped: [] };
  result = {
    imported: [imported({ key: "profiles/voice", slug: "voice", name: "voice", memory: 0, skills: 0, instructions: true, excludedSkills: 1, excludedMemory: 1 })],
    notImported: [{ key: "profiles/bare", name: "bare", reason: "nothing-selected", skipped: [] }],
    failed: [], skipped: [],
  };
  await mount();
  await click(button("Choose content"));
  await click(sectionButton("Skills", "Clear all"));
  await click(sectionButton("Memory", "Clear all"));
  assert.match(dialogText(), /Instructions only/, "a Bot with a soul and nothing else is still a Bot");
  assert.equal(importButton().disabled, false);

  // The second Bot has no instructions: uncheck everything and Import waits.
  const bareSection = botSection("bare");
  await click([...bareSection.querySelectorAll("button")].find((element) => element.textContent?.trim() === "Choose content") as HTMLButtonElement);
  for (const candidate of [...bareSection.querySelectorAll("button")].filter((element) => element.textContent?.trim() === "Clear all")) await click(candidate);
  assert.match(dialogText(), /Nothing selected to import for this Bot\./);
  assert.equal(importButton().disabled, true, "an empty Bot can't be imported");
  // Unchecking that Bot is the other way out.
  const bots = [...document.querySelectorAll('input[type="checkbox"]')].filter((element) => element.id.endsWith("-bot"));
  await clickCheckbox(bots[1] as HTMLInputElement);
  assert.equal(importButton().disabled, false);
  await click(importButton());
  const sent = importBody();
  assert.deepEqual(sent?.keys, ["profiles/voice"]);
  // The result tells the two apart: a choice is not a skipped item.
  assert.deepEqual(heading("h3"), ["Import complete"], "leaving content out never reads as a skip");
  const text = dialogText();
  assert.match(text, /2 items not selected/);
  assert.match(text, /Nothing was selected to import\./);
});

test("a11y: no control inside a label, aria-expanded and aria-controls, one live region and focus kept on bulk actions", async () => {
  const skills = Array.from({ length: 3 }, (_, n) => skillRow(`skill-${n}`, { description: `Thing ${n}.` }));
  preview = { source: "hermes", root: "/home/me/.hermes", bots: [bot({ name: "sena", instructions: "You are Sena.", memory: [memoryRow("MEMORY.md")], skills })], skipped: [] };
  await mount();
  assert.equal(document.querySelectorAll("label button").length, 0, "no button sits inside a label");
  const nameLabels = [...document.querySelectorAll("label")].filter((element) => element.textContent?.trim() === "sena");
  assert.equal(nameLabels.length, 1);
  assert.equal(Boolean(nameLabels[0].querySelector("input, button")), false, "the Bot's checkbox and its unfold button are siblings of the label");

  const expand = button("Choose content");
  assert.equal(expand.getAttribute("aria-expanded"), "false");
  const panelId = expand.getAttribute("aria-controls") ?? "";
  assert.ok(panelId);
  assert.equal(Boolean(document.getElementById(panelId)), false, "nothing is unfolded yet");
  await click(expand);
  assert.equal(button("Choose content").getAttribute("aria-expanded"), "true");
  assert.ok(document.getElementById(panelId), "the button controls the panel it opened");

  // A section action keeps focus where it was and announces once, in a single status region.
  const clear = sectionButton("Skills", "Clear all");
  clear.focus();
  await click(clear);
  assert.equal(document.activeElement, sectionButton("Skills", "Select all"), "focus stays on the action, whose label changed");
  const statuses = [...document.querySelectorAll('[role="status"]')];
  assert.equal(statuses.length, 1, "one live region, never one per checkbox");
  assert.match(statuses[0].textContent ?? "", /Custom selection for sena\./);
  for (const label of document.querySelectorAll("label")) assert.equal(label.querySelectorAll("input, button").length <= 1, true, "a row label holds at most its own checkbox");

  // Rows keep their own labels: checking one doesn't announce anything.
  await clickCheckbox(rowCheckbox("skill-1"));
  assert.match(document.querySelector('[role="status"]')?.textContent ?? "", /Custom selection for sena\./, "no second announcement");
});

test("a Bot emptied by the shared preview limit stays importable directly in All content mode", async () => {
  preview = {
    source: "hermes",
    root: "/home/me/.hermes",
    bots: [
      bot({ key: "profiles/first", name: "first", instructions: "First.", skills: [skillRow("alpha")] }),
      bot({ key: "profiles/second", name: "second", instructions: "", memory: [], skills: [], incomplete: { bot: true }, skipped: [{ path: "profiles/second/SOUL.md", reason: "limit" }] }),
    ],
    skipped: [{ path: "profiles/second/SOUL.md", reason: "limit" }],
  };
  await mount();
  const botCheckboxes = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  await clickCheckbox(botCheckboxes[0]); // uncheck "first", leaving only the limit-emptied "second"
  assert.doesNotMatch(document.body.textContent ?? "", /Nothing selected to import for this Bot\./);
  const submit = button("Import 1 Bot");
  assert.equal(submit.disabled, false, "a limit-emptied Bot in All content mode can still be imported directly");
});
