import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import { fileURLToPath } from "node:url";

// The real External memory card, real React DOM; only HTTP is mocked.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: "http://memory-external.test" }));
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLInputElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IntersectionObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.getComputedStyle = (element) => window.getComputedStyle(element);
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "memory-external-test-entry", resolveId: (id) => id.endsWith("virtual:memory-external") ? "\0memory-external" : undefined,
    load: (id) => id === "\0memory-external" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export { ExternalMemoryCard } from ${JSON.stringify(`${src}components/MemoryExternal.tsx`)};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:memory-external", write: false },
});
const testDir = await mkdtemp(join(tmpdir(), "bot-memory-external-"));
const testEntry = join(testDir, "components.mjs");
await writeFile(testEntry, entryChunk(bundle).code);
const { createElement: h, act, createRoot, ExternalMemoryCard } = await import(pathToFileURL(testEntry).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(testDir, { recursive: true, force: true }); });

const bot = { slug: "alpha", name: "Alpha" };
const settings = (patch = {}) => ({ provider: "none", endpoint: "", tool: "", textArgument: "content", namespaceArgument: null, credentialId: null, timeoutMs: 5000, ...patch });
const preview = {
  transport: "http-webhook", method: "POST", url: "http://127.0.0.1:8765/remember",
  headers: { "content-type": "application/json", authorization: "Bearer [Vault token]" },
  body: { version: 1, namespace: "bot:alpha", text: "User: Deploy the staging build and tell me what changed." },
  note: "Your memory service may run its own model over the text it receives and bill you for it.",
};
let root, host, state, calls;
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const button = (label: string) => [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim().includes(label));
/** A button by its exact label, so "Save" never matches "Saved". */
const exact = (label: string) => [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label);
const toggle = () => host.querySelector('[role="switch"]');
async function click(target: Element | null | undefined) { assert.ok(target, "the control is rendered"); await act(async () => { target.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); }); await settle(); }
async function typeInto(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await settle();
}

beforeEach(() => {
  state = { settings: settings(), carriesNamespace: false, bot: { slug: "alpha", name: "Alpha", enabled: false, autoRetain: true, namespace: "bot:alpha", approved: false }, enabledBots: [] };
  calls = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push(`${method} ${url}`);
    if (String(url) === "/api/memory/external/tools") {
      return new Response(JSON.stringify({
        tools: [{ name: "retain", description: "Save a memory", arguments: [{ name: "content", type: "string", required: true }, { name: "collection", type: "string", required: false }] }],
        suggestion: { tool: "retain", textArgument: "content" },
      }), { status: 200 });
    }
    if (String(url).startsWith("/api/memory/external/preview")) return new Response(JSON.stringify({ preview, confirmation: "confirm-1" }), { status: 200 });
    if (String(url) === "/api/memory/external" && method === "PUT") {
      const body = JSON.parse(String(init.body));
      const destinationChanged = body.settings.endpoint !== state.settings.endpoint || body.settings.provider !== state.settings.provider;
      state.settings = body.settings;
      // The gateway pauses an enabled Bot when the destination changes; the card must show it without a reload.
      if (destinationChanged && state.bot.enabled) state.bot = { ...state.bot, approved: false };
      return new Response(JSON.stringify({ settings: body.settings }), { status: 200 });
    }
    if (String(url).startsWith("/api/bots/")) {
      const body = JSON.parse(String(init.body));
      state.bot = { ...state.bot, enabled: body.enabled, namespace: body.namespace ?? state.bot.namespace, approved: body.confirm === true || state.bot.approved };
      return new Response(JSON.stringify({ bot: state.bot }), { status: 200 });
    }
    return new Response(JSON.stringify({ ...state, credentials: [{ id: "vault-1", title: "Memory token" }] }), { status: 200 });
  }) as typeof fetch;
  host = document.createElement("main"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

test("retain is off until the exact outgoing call is shown", async () => {
  await act(async () => root.render(h(ExternalMemoryCard, { bot })));
  await settle();
  assert.match(host.textContent ?? "", /External memory/u);
  assert.equal(toggle(), null, "with no provider there is nothing to enable");

  // Choosing a provider alone does not unlock it.
  await click(button("HTTP webhook"));
  assert.equal(toggle()?.getAttribute("aria-checked"), "false");
  assert.ok(toggle()?.hasAttribute("disabled"), "the toggle waits for a preview");
  await typeInto(host.querySelector('input[aria-label="Webhook URL"]') as HTMLInputElement, "http://127.0.0.1:8765/remember");
  assert.equal(toggle()?.hasAttribute("disabled"), true, "an unsaved provider keeps the toggle shut");
  await click(button("Save provider"));
  assert.equal(state.settings.endpoint, "http://127.0.0.1:8765/remember");
  assert.equal(toggle()?.hasAttribute("disabled"), true, "a saved provider still needs the preview");

  await click(button("Preview the outgoing call"));
  const shown = host.textContent ?? "";
  assert.match(shown, /This is exactly what leaves the machine/u);
  assert.match(shown, /POST http:\/\/127\.0\.0\.1:8765\/remember/u);
  assert.match(shown, /Bearer \[Vault token\]/u, "the token is shown masked, never in the clear");
  assert.match(shown, /may run its own model over the text it receives and bill you for it/u);
  assert.equal(toggle()?.hasAttribute("disabled"), false, "the toggle opens after the preview");

  await click(toggle());
  const put = calls.find((call) => call.startsWith("PUT /api/bots/alpha/external-memory"));
  assert.ok(put, "enabling saves this Bot's switch");
  assert.equal(toggle()?.getAttribute("aria-checked"), "true");
});

test("a new provider or a namespace edit is a visible, separate step", async () => {
  state.settings = settings({ provider: "http-webhook", endpoint: "http://127.0.0.1:8765/remember" });
  await act(async () => root.render(h(ExternalMemoryCard, { bot })));
  await settle();
  await click(button("Preview the outgoing call"));
  assert.equal(toggle()?.hasAttribute("disabled"), false);
  // Switching provider hides the preview for the old call and closes the toggle again.
  await click(button("MCP server"));
  assert.equal(host.textContent?.includes("This is exactly what leaves the machine"), false);
  assert.equal(toggle()?.hasAttribute("disabled"), true);
  // The namespace is explicit and shown for this Bot.
  assert.equal((host.querySelector("input[aria-label=\"This Bot's namespace\"]") as HTMLInputElement).value, "bot:alpha");
});

test("changing the namespace withdraws a preview that named the old one", async () => {
  state.settings = settings({ provider: "http-webhook", endpoint: "http://127.0.0.1:8765/remember" });
  await act(async () => root.render(h(ExternalMemoryCard, { bot })));
  await settle();
  await click(button("Preview the outgoing call"));
  assert.match(host.textContent ?? "", /This is exactly what leaves the machine/u);
  const field = host.querySelector("input[aria-label=\"This Bot's namespace\"]") as HTMLInputElement;
  await typeInto(field, "threebot-tester");
  assert.equal((host.textContent ?? "").includes("This is exactly what leaves the machine"), false, "the old preview described another destination");
  assert.equal(toggle()?.hasAttribute("disabled"), true, "and the switch waits for a preview of the new namespace");
  await click(exact("Save"));
  assert.equal(state.bot.namespace, "threebot-tester", "the typed namespace is saved even while retain is off");
  const saved = calls.filter((call) => call.startsWith("PUT /api/bots/")).at(-1);
  assert.ok(saved, "the namespace is saved with a request of its own");
});

test("an MCP server's own tools fill the mapping", async () => {
  state.settings = settings({ provider: "mcp", endpoint: "http://127.0.0.1:8765/mcp", tool: "retain", textArgument: "content" });
  await act(async () => root.render(h(ExternalMemoryCard, { bot })));
  await settle();
  // Discovery only reads the saved server: an unsaved edit must save first.
  await typeInto(host.querySelector('input[aria-label="MCP server URL"]') as HTMLInputElement, "http://127.0.0.1:9999/mcp");
  assert.ok(button("Read tools")?.hasAttribute("disabled"), "Read tools waits for saved settings");
  await click(button("Save provider"));
  await click(button("Read tools"));
  assert.equal(calls.filter((call) => call.startsWith("GET /api/memory/external/tools")).length, 1, "the card reads the server's own tools");
  assert.equal(calls.some((call) => call.includes("endpoint=")), false, "the token's endpoint never travels in the query");
  assert.equal((host.querySelector('select[aria-label="Save tool"]') as HTMLSelectElement).value, "retain");
  assert.equal((host.querySelector('select[aria-label="Text argument"]') as HTMLSelectElement).value, "content");
  await click(button("Preview the outgoing call"));
  assert.match(host.textContent ?? "", /retain/u);
});

test("a Bot paused by a destination change waits for the preview before it resumes", async () => {
  state.settings = settings({ provider: "http-webhook", endpoint: "http://127.0.0.1:8765/remember" });
  state.bot = { slug: "alpha", name: "Alpha", enabled: true, autoRetain: true, namespace: "bot:alpha", approved: false };
  await act(async () => root.render(h(ExternalMemoryCard, { bot })));
  await settle();
  const alert = host.querySelector('[role="alert"]');
  assert.match(alert?.textContent ?? "", /destination changed/u);
  const confirm = [...(alert?.querySelectorAll("button") ?? [])].find((node) => node.textContent?.trim() === "Confirm destination");
  assert.ok(confirm?.hasAttribute("disabled"), "the paused Bot cannot resume without the new call on screen");
  await click(button("Preview the outgoing call"));
  assert.equal(confirm?.hasAttribute("disabled"), false, "the preview unlocks the confirmation");
  await click(confirm);
  assert.equal(state.bot.approved, true);
});

test("a destination saved in another tab shows as paused as soon as the provider is saved", async () => {
  state.settings = settings({ provider: "http-webhook", endpoint: "http://127.0.0.1:8765/remember" });
  state.bot = { slug: "alpha", name: "Alpha", enabled: true, autoRetain: true, namespace: "bot:alpha", approved: true };
  await act(async () => root.render(h(ExternalMemoryCard, { bot })));
  await settle();
  assert.equal(host.querySelector('[role="alert"]'), null, "an approved Bot shows no pause notice");
  await typeInto(host.querySelector('input[aria-label="Webhook URL"]') as HTMLInputElement, "http://127.0.0.1:8765/other");
  await click(button("Save provider"));
  const alert = host.querySelector('[role="alert"]');
  assert.match(alert?.textContent ?? "", /destination changed/u, "the card reads the Bot back instead of assuming it is still approved");
});

test("an unsaved namespace keeps preview and confirmation closed", async () => {
  state.settings = settings({ provider: "http-webhook", endpoint: "http://127.0.0.1:8765/remember" });
  await act(async () => root.render(h(ExternalMemoryCard, { bot })));
  await settle();
  const field = host.querySelector("input[aria-label=\"This Bot's namespace\"]") as HTMLInputElement;
  await typeInto(field, "work");
  assert.ok(button("Preview the outgoing call")?.hasAttribute("disabled"), "the preview waits for the namespace to be saved");
  assert.ok(toggle()?.hasAttribute("disabled"), "so does the switch");
  await click(exact("Save"));
  assert.equal(button("Preview the outgoing call")?.hasAttribute("disabled"), false);
});
