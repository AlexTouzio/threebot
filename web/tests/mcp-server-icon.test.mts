import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

// The real icon and sign-in card in React DOM. The gateway's /api/mcp/icons answer is the external boundary.
// React's scheduler keeps a MessageChannel open; closing it lets the test process end.
const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } } as typeof globalThis.MessageChannel;
const window = domWindow(new Window({ url: "https://mcp-icon.test/chat", settings: { navigation: { disableChildFrameNavigation: true }, enableImageFileLoading: false } }));
for (const key of ["window", "document", "navigator", "history", "location", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"]) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: "silent", define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{ name: "mcp-icon-test", resolveId: (id) => id.endsWith("virtual:mcp-icon") ? "\0mcp-icon" : undefined,
    load: (id) => id === "\0mcp-icon" ? `
      export { createElement, act, StrictMode } from "react";
      export { I18nProvider } from ${JSON.stringify(src + "i18n/index.tsx")};
      export { createRoot } from "react-dom/client";
      export { McpServerIcon } from ${JSON.stringify(src + "components/McpServerIcon.tsx")};
      export { McpSignInCard } from ${JSON.stringify(src + "components/McpSignInCard.tsx")};
      export { notifyMcpChange } from ${JSON.stringify(src + "lib/mcp.ts")};` : undefined }],
  ssr: { noExternal: true }, build: { ssr: "virtual:mcp-icon", write: false, rollupOptions: { output: { codeSplitting: false } } },
});
const directory = await mkdtemp(join(tmpdir(), "bot-mcp-icon-"));
const filename = join(directory, "mcp-icon.mjs"); await writeFile(filename, entryChunk(bundle).code);
const { createElement: h, act, createRoot, McpServerIcon, McpSignInCard, notifyMcpChange, I18nProvider, StrictMode } = await import(pathToFileURL(filename).href);
after(async () => { for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close(); await rm(directory, { recursive: true }); });

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const SVG = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI+PHJlY3Qgd2lkdGg9IjE2IiBoZWlnaHQ9IjE2Ii8+PC9zdmc+";
let root: { render(node: unknown): void; unmount(): void };
let host: HTMLElement;
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
const render = async (node: unknown) => act(async () => { root.render(node); await flush(); });
const icon = () => host.querySelector<HTMLElement>("[data-mcp-icon]")!;
const button = (text: string) => [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === text);
const click = (element: HTMLElement) => act(async () => { element.click(); await flush(); });
const enterAddress = (address: string) => act(async () => {
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, address);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
});

beforeEach(() => { host = document.createElement("main"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); await flush(); document.body.replaceChildren(); mock.restoreAll(); });

test("a PNG or SVG data URL from T3 shows as the server's image, on a white tile", async () => {
  for (const src of [PNG, SVG]) {
    await render(h(McpServerIcon, { icon: src }));
    const img = icon().querySelector("img")!;
    assert.equal(icon().dataset.mcpIcon, "image");
    assert.equal(img.getAttribute("src"), src);
    assert.equal(img.getAttribute("alt"), "", "decorative: the server's name is next to it");
    assert.ok(icon().className.includes("bg-white"), "a dark mark stays visible in a dark theme");
    assert.equal(icon().getAttribute("aria-hidden"), "true");
  }
});

test("an address, a script or HTML is never loaded: the plain glyph shows instead", async () => {
  for (const src of ["https://evil.test/logo.png", "javascript:alert(1)", "data:text/html;base64,PHNjcmlwdD4=", "data:image/svg+xml,<svg onload=alert(1)>", "", null, undefined]) {
    await render(h(McpServerIcon, { icon: src }));
    assert.equal(icon().querySelector("img"), null, String(src));
    assert.equal(icon().dataset.mcpIcon, "url");
    assert.ok(icon().querySelector("svg"), "the globe glyph");
  }
  await render(h(McpServerIcon, { command: true }));
  assert.equal(icon().dataset.mcpIcon, "command", "a command server gets the terminal glyph");
});

test("an image that fails to load gives way to the glyph, and a new icon is tried again", async () => {
  await render(h(McpServerIcon, { icon: PNG }));
  await act(async () => { icon().querySelector("img")!.dispatchEvent(new window.Event("error")); await flush(); });
  assert.equal(icon().querySelector("img"), null);
  assert.equal(icon().dataset.mcpIcon, "url");
  await render(h(McpServerIcon, { icon: SVG }));
  assert.equal(icon().querySelector("img")!.getAttribute("src"), SVG);
});

test("the chat sign-in card shows the server's icon from the gateway, checked again in the browser", async () => {
  const asked: string[] = [];
  let answer: Record<string, string> = { calendar: PNG, docs: "javascript:alert(1)" };
  mock.method(globalThis, "fetch", async (path: string) => { asked.push(path); return new Response(JSON.stringify({ icons: answer }), { headers: { "content-type": "application/json" } }); });
  const notice = { threadId: "t", providerThreadId: "p", server: "calendar", at: "2026-01-01T00:00:00Z", itemId: "i" };
  await render(h("div", null, h(McpSignInCard, { notice }), h(McpSignInCard, { notice: { ...notice, server: "docs", itemId: "j" } })));
  const cards = [...host.querySelectorAll<HTMLElement>("[data-mcp-sign-in]")];
  assert.equal(cards[0].querySelector("[data-mcp-icon] img")!.getAttribute("src"), PNG);
  assert.equal(cards[1].querySelector("[data-mcp-icon] img"), null, "an icon that isn't an image data URL never reaches an <img>");
  assert.deepEqual(asked, ["/api/mcp/icons"], "both cards share one request");
  // After an MCP change the icons are read again.
  answer = { calendar: SVG };
  await act(async () => { notifyMcpChange(); await flush(); await flush(); });
  assert.equal(asked.length, 2);
  assert.equal(host.querySelector("[data-mcp-sign-in=calendar] [data-mcp-icon] img")!.getAttribute("src"), SVG);
});

test("the sign-in card falls back to the glyph when the gateway can't answer", async () => {
  mock.method(globalThis, "fetch", async () => new Response("{}", { status: 503 }));
  notifyMcpChange();
  await render(h(McpSignInCard, { notice: { threadId: "t", providerThreadId: "p", server: "calendar", at: "2026-01-02T00:00:00Z", itemId: "k" } }));
  assert.equal(host.querySelector("[data-mcp-icon]")!.getAttribute("data-mcp-icon"), "url");
  assert.ok(host.textContent!.includes("needs a sign-in"));
});

test("the Spanish phone flow retries a bare 502 once and completes on the same machine", async () => {
  const target = { threadId: "t%3A1", providerThreadId: "Codex:%3A2", server: "planner" };
  const notice = { ...target, environmentId: "desk-2", at: "2026-03-01T00:00:00Z", itemId: "phone" };
  const page = "https://id.test/authorize";
  const callbackUrl = "http://localhost:4321/callback?code=example";
  const requests: unknown[] = [];
  let starts = 0;
  mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    if (path === "/api/mcp/icons?environmentId=desk-2") return Response.json({ icons: { planner: PNG } });
    requests.push([path, JSON.parse(String(init.body))]);
    if (path.includes("/start?")) return ++starts === 1 ? new Response("<html>Proxy error</html>", { status: 502 }) : Response.json({ authorizationUrl: page, signedInAt: null });
    if (path.includes("/check?")) return Response.json({ signedIn: false });
    return Response.json({ signedInAt: "2026-03-02T00:00:00Z" });
  });
  await render(h(StrictMode, null, h(I18nProvider, { initialLocale: "es", persist: false }, h(McpSignInCard, { notice }))));
  assert.equal(icon().querySelector("img")?.getAttribute("src"), PNG);
  await click(button("Iniciar sesión")!);
  const alert = document.querySelector('[role="alert"]')!;
  assert.match(alert.textContent!, /T3 Code.*HTTP 502/);
  assert.doesNotMatch(alert.textContent!, /Proxy error/);
  assert.equal(starts, 1, "strict mode must not replace the first attempt");
  assert.ok(document.querySelector('[role="dialog"].mcp-sign-in-sheet'));
  await click(button("Reintentar")!);
  assert.equal(document.querySelector('[role="alert"]'), null);
  const link = document.querySelector<HTMLAnchorElement>('[role="dialog"] a')!;
  assert.equal(link.getAttribute("href"), page);
  await act(async () => { link.addEventListener("click", (e) => e.preventDefault()); link.click(); });
  await act(async () => { window.dispatchEvent(new window.Event("focus")); await flush(); });
  await enterAddress(callbackUrl);
  await click(button("Finalizar inicio de sesión")!);
  assert.deepEqual(requests, [
    ["/api/mcp/sign-in/start?environmentId=desk-2", target], ["/api/mcp/sign-in/start?environmentId=desk-2", target],
    ["/api/mcp/sign-in/check?environmentId=desk-2", target], ["/api/mcp/sign-in/complete?environmentId=desk-2", { ...target, callbackUrl }],
  ]);
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.match(host.textContent!, /Sesión iniciada en planner/);
  assert.doesNotMatch(localStorage.getItem("threebot.mcpSignedIn")!, /code=example/);
});

test("a missing pairing points to Machines and a malformed retry cannot mark the app signed in", async () => {
  const notice = { threadId: "t4", environmentId: "desk-2", providerThreadId: "p4", server: "calendar", at: "2026-03-01T00:00:00Z", itemId: "offline" };
  let starts = 0;
  mock.method(globalThis, "fetch", async (path: string) => {
    if (path.includes("/icons")) return Response.json({});
    assert.equal(path, "/api/mcp/sign-in/start?environmentId=desk-2");
    return ++starts === 1 ? Response.json({ error: "Machine unavailable" }, { status: 503 }) : Response.json({});
  });
  await render(h(I18nProvider, { initialLocale: "es", persist: false }, h(McpSignInCard, { notice })));
  await click(button("Iniciar sesión")!);
  assert.match(document.querySelector('[role="alert"]')!.textContent!, /Configuración → Equipos/);
  await click(button("Reintentar")!);
  assert.match(document.querySelector('[role="alert"]')!.textContent!, /HTTP 502/);
  assert.equal(starts, 2);
  assert.ok(button("Iniciar sesión"));
});

test("expired approval discards the old address and starts over only on Retry", async () => {
  const notice = { threadId: "t3", environmentId: "desk", providerThreadId: "p3", server: "mail", at: "2026-03-01T00:00:00Z", itemId: "expired" };
  let starts = 0, completions = 0;
  mock.method(globalThis, "fetch", async (path: string) => {
    if (path.includes("/icons")) return Response.json({});
    if (path.includes("/start")) return Response.json({ authorizationUrl: "https://id.test/approve/" + ++starts });
    assert.ok(path.includes("/complete"));
    completions++;
    return Response.json({ error: "Start the sign-in to mail again." }, { status: 410 });
  });
  await render(h(McpSignInCard, { notice }));
  await click(button("Sign in")!);
  await enterAddress("http://localhost/callback?code=expired");
  await click(button("Finish sign-in")!);
  assert.match(document.querySelector('[role="alert"]')!.textContent!, /expired/);
  assert.equal(document.querySelector('[role="dialog"] input'), null);
  assert.equal(starts, 1);
  await click(button("Retry")!);
  assert.equal(document.querySelector('[role="dialog"] a')?.getAttribute("href"), "https://id.test/approve/2");
  assert.equal(document.querySelector<HTMLInputElement>('[role="dialog"] input')?.value, "");
  assert.ok(button("Finish sign-in")!.hasAttribute("disabled"));
  assert.equal(completions, 1);
  assert.ok(button("Sign in"));
});

test("a stale T3 session explains how to recover and a late success after cancel cannot mark a card", async () => {
  const notice = { threadId: "t2", providerThreadId: "pt", server: "files", at: "2026-03-01T00:00:00Z", itemId: "stale" };
  let reply = async () => Response.json({ error: "The agent session has ended. Send a message, then sign in again." }, { status: 502 });
  mock.method(globalThis, "fetch", (path: string) => path.includes("/icons") ? Response.json({}) : reply());
  await render(h(McpSignInCard, { notice }));
  await click(button("Sign in")!);
  assert.match(document.querySelector('[role="alert"]')!.textContent!, /Send it a message/);
  assert.equal(button("Retry"), undefined);
  await click(button("Close")!);
  const pending = Promise.withResolvers<Response>();
  reply = () => pending.promise;
  await click(button("Sign in")!);
  await click(button("Cancel")!);
  await act(async () => { pending.resolve(Response.json({ authorizationUrl: null, signedInAt: "2026-03-02T00:00:00Z" })); await flush(); });
  assert.ok(button("Sign in"));
  assert.doesNotMatch(localStorage.getItem("threebot.mcpSignedIn") ?? "", /files/);
});

test("after a slow answer the icons are read once more, for the ones the gateway found meanwhile, and no more", async () => {
  let calls = 0, skew = 0;
  const realNow = Date.now;
  mock.method(Date, "now", () => realNow() + skew);
  mock.method(globalThis, "fetch", async () => {
    calls++;
    skew += 3000; // every answer is slow
    return new Response(JSON.stringify({ icons: calls === 1 ? {} : { calendar: PNG } }), { headers: { "content-type": "application/json" } });
  });
  notifyMcpChange();
  await render(h(McpSignInCard, { notice: { threadId: "t", providerThreadId: "p", server: "calendar", at: "2026-01-03T00:00:00Z", itemId: "s" } }));
  assert.equal(icon().dataset.mcpIcon, "url", "nothing found yet");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5300)); });
  assert.equal(calls, 2, "read once more");
  assert.equal(icon().querySelector("img")!.getAttribute("src"), PNG);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5300)); });
  assert.equal(calls, 2, "a second slow answer doesn't start polling");
});
