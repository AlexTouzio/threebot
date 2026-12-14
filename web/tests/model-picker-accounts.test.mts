import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import { en, validateCatalog, type LocaleCode, type MessageCatalog } from "../../shared/i18n/index.mts";
import es from "../../shared/i18n/locales/es.mts";
import ptBR from "../../shared/i18n/locales/pt-BR.mts";
import fr from "../../shared/i18n/locales/fr.mts";
import de from "../../shared/i18n/locales/de.mts";
import ja from "../../shared/i18n/locales/ja.mts";
import zhCN from "../../shared/i18n/locales/zh-CN.mts";
import ko from "../../shared/i18n/locales/ko.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};

const window = domWindow(new Window({ url: "http://model-picker.test", width: 390, height: 844 }));
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLInputElement",
  "SVGElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "localStorage",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IntersectionObserver",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const src = fileURLToPath(new URL("../src/", import.meta.url));

const bundle = await buildOnce({
  root: webRoot,
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "model-picker-accounts-test-entry",
      resolveId: (id) => (id.endsWith("virtual:model-picker-accounts") ? "\0model-picker-accounts" : undefined),
      load: (id) =>
        id === "\0model-picker-accounts"
          ? `
            export { createElement, act, useState } from "react";
            export { createRoot } from "react-dom/client";
            export { ModelPicker, ModelLabel, modelDisplayName, listModelItems } from ${JSON.stringify(`${src}components/ModelPicker.tsx`)};
            export {
              buildProviderAccountMeta,
              buildAccountQuotaMap,
              findAmbiguousModels,
              providerAvailability,
              resolvePickerProviders,
              summarizeAccountQuota,
            } from ${JSON.stringify(`${src}lib/modelPicker.ts`)};
            export {
              clearUsageDashboardCache,
              fetchUsageDashboard,
              loadNormalizedProviderLimits,
              parseProviderUsageLimits,
              peekCachedProviderLimits,
            } from ${JSON.stringify(`${src}lib/usageApi.ts`)};
            export { peekProviderData, watchProviderDataForScope } from ${JSON.stringify(`${src}lib/providerData.ts`)};
            export { environmentT3, t3, threadKey } from ${JSON.stringify(`${src}lib/t3.ts`)};
            export { useApp } from ${JSON.stringify(`${src}store.ts`)};
            export { I18nProvider } from ${JSON.stringify(`${src}i18n/index.tsx`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: {
    ssr: "virtual:model-picker-accounts",
    write: false,
    rollupOptions: { output: { codeSplitting: false } },
  },
});

const dir = await mkdtemp(join(tmpdir(), "threebot-model-picker-accounts-"));
const entryFile = join(dir, "entry.mjs");
await writeFile(entryFile, entryChunk(bundle).code);

const {
  createElement: h,
  act,
  useState,
  createRoot,
  ModelPicker,
  ModelLabel,
  modelDisplayName,
  listModelItems,
  buildProviderAccountMeta,
  buildAccountQuotaMap,
  findAmbiguousModels,
  providerAvailability,
  resolvePickerProviders,
  summarizeAccountQuota,
  clearUsageDashboardCache,
  fetchUsageDashboard,
  loadNormalizedProviderLimits,
  parseProviderUsageLimits,
  peekCachedProviderLimits,
  peekProviderData,
  watchProviderDataForScope,
  environmentT3,
  t3,
  threadKey,
  useApp,
  I18nProvider,
} = await import(pathToFileURL(entryFile).href);

after(async () => {
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

const effortOption = {
  id: "effort",
  label: "Effort",
  type: "select" as const,
  options: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
  ],
};

const claudeModels = [
  { slug: "claude-opus-5-5", name: "Claude Opus 5.5", capabilities: { optionDescriptors: [effortOption] } },
  { slug: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", capabilities: { optionDescriptors: [effortOption] } },
];

const originalFetch = globalThis.fetch;
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const click = async (el: Element | null) => {
  assert.ok(el, "expected interactive element");
  await act(async () => {
    (el as HTMLElement).click();
    await flush();
  });
};

const setInput = async (input: HTMLInputElement | null, value: string) => {
  assert.ok(input, "expected input");
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
    await flush();
  });
};

beforeEach(() => {
  window.localStorage.clear();
  clearUsageDashboardCache();
  globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
  useApp.setState({
    auth: "unknown",
    connection: "closed",
    offline: false,
    dialog: null,
    providers: [],
    allProviders: [],
    providerModelPreferences: {},
    machines: null,
  });
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    await flush();
  });
  document.body.replaceChildren();
  clearUsageDashboardCache();
  globalThis.fetch = originalFetch;
});

test("buildProviderAccountMeta differentiates sibling accounts with parenthetical names, identical displayNames, emails, labels, and instanceId fallback", () => {
  const parenthetical = [
    { instanceId: "claude-personal", driver: "claudeAgent", displayName: "Claude (Personal)", enabled: true, status: "ready", auth: { email: "me@gmail.com", label: "Pro" }, models: claudeModels },
    { instanceId: "claude-work", driver: "claudeAgent", displayName: "Claude (Work)", enabled: true, status: "ready", auth: { email: "me@acme.com", label: "Max" }, models: claudeModels },
  ];
  const metaA = buildProviderAccountMeta(parenthetical);
  assert.equal(metaA.get("claude-personal")?.tabLabel, "Claude (Personal)");
  assert.equal(metaA.get("claude-personal")?.badgeLabel, "Personal");
  assert.equal(metaA.get("claude-personal")?.identityDetail, "me@gmail.com · Pro");
  assert.equal(metaA.get("claude-personal")?.shortMark, "P");
  assert.equal(metaA.get("claude-work")?.badgeLabel, "Work");
  assert.equal(metaA.get("claude-work")?.shortMark, "W");

  const identicalNames = [
    { instanceId: "claude-1", driver: "claudeAgent", displayName: "Claude", enabled: true, status: "ready", auth: { email: "alice@gmail.com", label: "Pro" }, models: claudeModels },
    { instanceId: "claude-2", driver: "claudeAgent", displayName: "Claude", enabled: true, status: "ready", auth: { email: "alice@acme.com", label: "Max" }, models: claudeModels },
  ];
  const metaB = buildProviderAccountMeta(identicalNames);
  assert.equal(metaB.get("claude-1")?.tabLabel, "Claude · alice@gmail.com");
  assert.equal(metaB.get("claude-2")?.tabLabel, "Claude · alice@acme.com");
  assert.equal(metaB.get("claude-1")?.badgeLabel, "alice@gmail.com");
  assert.equal(metaB.get("claude-2")?.badgeLabel, "alice@acme.com");
  assert.notEqual(metaB.get("claude-1")?.shortMark, metaB.get("claude-2")?.shortMark);

  const noAuthIdentical = [
    { instanceId: "codex-home", driver: "codex", displayName: "Codex", enabled: true, status: "ready", models: [] },
    { instanceId: "codex-office", driver: "codex", displayName: "Codex", enabled: true, status: "ready", models: [] },
  ];
  const metaC = buildProviderAccountMeta(noAuthIdentical);
  assert.equal(metaC.get("codex-home")?.tabLabel, "Codex · codex-home");
  assert.equal(metaC.get("codex-office")?.tabLabel, "Codex · codex-office");

  assert.equal(modelDisplayName({ instanceId: "claude-work", model: "claude-opus-5-5" }, parenthetical), "Opus 5.5 (Work)");
  assert.equal(modelDisplayName({ instanceId: "claude-personal", model: "claude-opus-5-5" }, [parenthetical[0]]), "Opus 5.5");
});

test("summarizeAccountQuota reports truthful remaining % and reset, picks bottleneck general window, and never fabricates or cross-contaminates quotas", () => {
  const now = Date.parse("2026-12-13T04:00:00Z");
  const limits = parseProviderUsageLimits({
    providers: [
      {
        instanceId: "claude-personal",
        driver: "claudeAgent",
        displayName: "Claude (Personal)",
        enabled: true,
        usageLimits: {
          windows: [
            { id: "5h", label: "Session", usedPercent: 85, resetsAt: "2026-12-13T06:30:00Z" },
            { id: "weekly", label: "Weekly", usedPercent: 30, resetsAt: "2026-12-18T00:00:00Z" },
          ],
        },
      },
      {
        instanceId: "claude-unreported",
        driver: "claudeAgent",
        displayName: "Claude (Unreported)",
        enabled: true,
        usageLimits: { unavailable: { reason: "unsupported" }, windows: [] },
      },
    ],
  });

  const map = buildAccountQuotaMap(limits, now);
  const personal = map.get("claude-personal");
  assert.ok(personal);
  assert.equal(personal.primary.id, "5h");
  assert.equal(personal.primary.remainingPercent, 15);
  assert.equal(personal.primary.warning, true);
  assert.equal(personal.primary.exhausted, false);
  assert.equal(personal.primary.resetMs, 2.5 * 3_600_000);
  assert.equal(personal.windows.length, 2);

  // The account picker and Settings must agree even if only a fraction of a percent remains.
  const limit = limits.find((l) => l.id === "claude-personal")!;
  const near = { ...limit.windows[0], usedPercent: 99.99 };
  const summary = summarizeAccountQuota({ ...limit, windows: [near] }, now)!;
  assert.equal(summary.primary.remainingPercent, 1);
  assert.equal(summary.primary.exhausted, false);
  const full = { ...near, id: "full", usedPercent: 100 };
  const exhausted = summarizeAccountQuota({ ...limit, windows: [near, full] }, now)!;
  assert.equal(exhausted.primary.id, "full");
  assert.equal(exhausted.primary.remainingPercent, 0);
  assert.equal(exhausted.primary.exhausted, true);

  // Unavailable or absent account has no fabricated quota and does NOT inherit sibling driver quota.
  assert.equal(map.get("claude-unreported"), undefined);
  assert.equal(map.get("claude-work"), undefined);
  assert.equal(summarizeAccountQuota(null, now), null);
});

test("resolvePickerProviders orders ready first, keeps sign-in/unavailable accounts visible, and preserves a disabled selected account", () => {
  const ready = { instanceId: "claude-work", driver: "claudeAgent", displayName: "Claude (Work)", enabled: true, status: "ready", models: claudeModels };
  const signIn = { instanceId: "claude-personal", driver: "claudeAgent", displayName: "Claude (Personal)", enabled: true, status: "unavailable", auth: { status: "unauthenticated" }, models: [] };
  const disabledSelected = { instanceId: "codex-old", driver: "codex", displayName: "Codex (Old)", enabled: false, status: "disabled", models: [{ slug: "gpt-6.1-sol", name: "GPT-6.1 Sol" }] };
  const disabledOther = { instanceId: "pi-off", driver: "pi", displayName: "Pi", enabled: false, status: "disabled", models: [] };

  const all = [disabledOther, signIn, disabledSelected, ready];
  const visible = resolvePickerProviders(all, [ready], "codex-old");
  assert.deepEqual(visible.map((p) => p.instanceId), ["claude-work", "claude-personal", "codex-old"]);
  assert.equal(providerAvailability(ready), "ready");
  assert.equal(providerAvailability(signIn), "sign-in");
  assert.equal(providerAvailability(disabledSelected), "disabled");
});

test("ModelPicker differentiates same-model accounts, shows real quota remaining/reset without fabricating missing quotas, and never silently reroutes exhausted accounts", async () => {
  const resetsAt = new Date(Date.now() + 2 * 3_600_000 + 15 * 60_000).toISOString();
  const personal = {
    instanceId: "claude-personal",
    driver: "claudeAgent",
    displayName: "Claude (Personal)",
    enabled: true,
    status: "ready",
    auth: { status: "authenticated", email: "me@gmail.com", label: "Pro" },
    models: claudeModels,
    usageLimits: {
      windows: [{ id: "session", label: "Session", usedPercent: 100, resetsAt }],
    },
  };
  const work = {
    instanceId: "claude-work",
    driver: "claudeAgent",
    displayName: "Claude (Work)",
    enabled: true,
    status: "ready",
    auth: { status: "authenticated", email: "me@acme.com", label: "Max" },
    models: claudeModels,
  };
  useApp.setState({ allProviders: [personal, work], providers: [personal, work] });
  window.localStorage.setItem(
    "threebot:favorite-models",
    JSON.stringify(["claude-personal:claude-opus-5-5", "claude-work:claude-opus-5-5"]),
  );

  const picks: Array<{ instanceId: string; model: string }> = [];
  const Harness = () => {
    const [val, setVal] = useState({ instanceId: "claude-work", model: "claude-opus-5-5" });
    return h(ModelPicker, {
      value: val,
      onChange: (next) => {
        picks.push(next);
        setVal(next);
      },
    });
  };

  await act(async () => {
    root.render(h(Harness));
    await flush();
  });

  // Trigger shows model + account disambiguation badge.
  const trigger = host.querySelector(".model-trigger")!;
  assert.match(trigger.textContent ?? "", /Opus 5\.5/);
  assert.equal(trigger.querySelector('[data-account-badge="claude-work"]')?.textContent, "Work");

  await click(trigger);

  // Active tab is Work: shows identity detail, and NO fabricated quota because Work reports none.
  const workBanner = document.querySelector('[data-account-banner="claude-work"]');
  assert.ok(workBanner);
  assert.match(workBanner.textContent ?? "", /me@acme\.com · Max/);
  assert.equal(workBanner.querySelector('[data-account-quota="claude-work"]'), null, "no fabricated quota for Work");

  // Switch to Personal tab: shows 0% left + reset countdown.
  const personalTab = document.querySelector('[data-provider-tab="claude-personal"]');
  await click(personalTab);
  const personalBanner = document.querySelector('[data-account-banner="claude-personal"]');
  assert.ok(personalBanner);
  assert.match(personalBanner.textContent ?? "", /0% left/);
  assert.match(personalBanner.textContent ?? "", /Resets in 2h/);

  // Picking Personal's exhausted Opus MUST emit claude-personal (no silent rerouting to Work!).
  const personalOpus = document.querySelector('[data-instance-id="claude-personal"][data-model-slug="claude-opus-5-5"]');
  await click(personalOpus);
  assert.equal(picks.at(-1)?.instanceId, "claude-personal");
  assert.equal(picks.at(-1)?.model, "claude-opus-5-5");

  // Favorites differentiates both same-model accounts cleanly.
  const favTab = [...document.querySelectorAll(".model-tab")].find((el) => el.textContent?.includes("Favorites")) ?? null;
  await click(favTab);
  const favAccounts = [...document.querySelectorAll("[data-model-account]")].map((el) => el.textContent ?? "");
  assert.equal(favAccounts.length, 2);
  assert.ok(favAccounts.some((text) => text.includes("Claude (Personal)") && text.includes("0% left")));
  assert.ok(favAccounts.some((text) => text.includes("Claude (Work)") && !text.includes("% left")));

  // Searching by email ("acme") within Favorites narrows strictly to the starred Work model.
  const search = document.querySelector<HTMLInputElement>(".model-search");
  await setInput(search, "acme");
  const favSearchRows = [...document.querySelectorAll(".model-row")];
  assert.equal(favSearchRows.length, 1);
  assert.equal(favSearchRows[0].getAttribute("data-instance-id"), "claude-work");

  // Searching by email ("acme") from a provider tab searches across accounts and finds both Work models.
  await click(personalTab);
  await setInput(search, "acme");
  const crossAccountRows = [...document.querySelectorAll(".model-row")];
  assert.equal(crossAccountRows.length, 2);
  assert.ok(crossAccountRows.every((row) => row.getAttribute("data-instance-id") === "claude-work"));
});

test("ModelPicker surfaces sign-in state/action, block picking non-ready models, and preserve existing selection IDs", async () => {
  const readyCodex = {
    instanceId: "codex-main",
    driver: "codex",
    displayName: "Codex",
    enabled: true,
    status: "ready",
    models: [{ slug: "gpt-6.1-sol", name: "GPT-6.1 Sol", capabilities: { optionDescriptors: [effortOption] } }],
  };
  const signedOutClaude = {
    instanceId: "claude-work",
    driver: "claudeAgent",
    displayName: "Claude (Work)",
    enabled: true,
    status: "unavailable",
    auth: { status: "unauthenticated", email: "me@acme.com" },
    message: "Session expired — sign in again.",
    models: claudeModels,
  };
  useApp.setState({ allProviders: [readyCodex, signedOutClaude], providers: [readyCodex] });

  const signInCalls: string[] = [];
  const selections: unknown[] = [];

  await act(async () => {
    root.render(
      h(ModelPicker, {
        key: "adapter",
        value: { instanceId: "claude-work", model: "claude-opus-5-5" },
        onChange: (sel) => selections.push(sel),
        onSignInProvider: (provider) => signInCalls.push(provider.instanceId),
      }),
    );
    await flush();
  });

  // Closed trigger preserves the selected model ID and shows the non-ready availability pill.
  const trigger = host.querySelector(".model-trigger")!;
  assert.match(trigger.textContent ?? "", /Opus 5\.5/);
  assert.equal(trigger.querySelector('[data-availability="sign-in"]')?.textContent, "Sign in");

  await click(trigger);

  // Tabs are labeled (phone-clear) and the panel opens on the current selection's account.
  const claudeTab = document.querySelector('[data-provider-tab="claude-work"]');
  assert.ok(claudeTab);
  assert.match(claudeTab.textContent ?? "", /Claude \(Work\)/);

  const banner = document.querySelector('[data-account-banner="claude-work"]');
  assert.ok(banner);
  assert.match(banner.textContent ?? "", /Sign in needed/);
  assert.match(banner.textContent ?? "", /Session expired/);

  // Non-ready non-selected model is disabled and does not emit a selection.
  const sonnetBtn = document.querySelector<HTMLButtonElement>('[data-instance-id="claude-work"][data-model-slug="claude-sonnet-4-5"]');
  assert.ok(sonnetBtn);
  assert.equal(sonnetBtn.disabled, true);
  await click(sonnetBtn);
  assert.equal(selections.length, 0);

  // Clicking Sign in forwards the exact provider to onSignInProvider.
  const signInBtn = document.querySelector('[data-provider-signin="claude-work"]');
  await click(signInBtn);
  assert.deepEqual(signInCalls, ["claude-work"]);

  // Default sign-in flow (when no custom adapter hook is passed) opens in-place per-account sign-in scoped to instanceId.
  const authRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    authRequests.push({ url, body });
    if (url === "/api/t3/providers/auth/start") {
      return new Response(
        JSON.stringify({
          supported: false,
          fallback: { provider: body.provider, install: null, signIn: "claude auth login", note: "Run on the host." },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  await act(async () => {
    root.render(
      h(ModelPicker, {
        key: "default-sign-in",
        value: { instanceId: "claude-work", model: "claude-opus-5-5" },
        onChange: () => {},
      }),
    );
    await flush();
  });
  await click(host.querySelector(".model-trigger"));
  await click(document.querySelector('[data-provider-signin="claude-work"]'));
  const connectBtn = [...document.querySelectorAll("button")].find((btn) => btn.getAttribute("aria-label") === "Connect Claude (Work)") ?? null;
  assert.ok(connectBtn, "per-account ProviderConnect modal opens in place");
  await click(connectBtn);
  assert.equal(authRequests[0]?.url, "/api/t3/providers/auth/start");
  assert.equal(authRequests[0]?.body.provider, "claudeAgent");
  assert.equal(authRequests[0]?.body.instanceId, "claude-work");
});

test("ModelPicker differentiates same-model accounts on labeled tabs, shows the options-footer account badge, and preserves unknown selection fallbacks", async () => {
  const resetsAt = new Date(Date.now() + 90 * 60_000).toISOString();
  const personal = {
    instanceId: "claude-personal",
    driver: "claudeAgent",
    displayName: "Claude",
    enabled: true,
    status: "ready",
    auth: { status: "authenticated", email: "me@gmail.com" },
    models: claudeModels,
    usageLimits: { windows: [{ id: "session", label: "Session", usedPercent: 84, resetsAt }] },
  };
  const work = {
    instanceId: "claude-work",
    driver: "claudeAgent",
    displayName: "Claude",
    enabled: true,
    status: "ready",
    auth: { status: "authenticated", email: "me@acme.com" },
    models: claudeModels,
  };
  useApp.setState({ allProviders: [personal, work], providers: [personal, work] });

  const picked: Array<{ instanceId: string; model: string }> = [];
  const Harness = () => {
    const [val, setVal] = useState({ instanceId: "claude-personal", model: "claude-opus-5-5", options: [{ id: "effort", value: "medium" }] });
    return h(ModelPicker, {
      value: val,
      onChange: (next) => {
        picked.push(next);
        setVal(next);
      },
    });
  };

  await act(async () => {
    root.render(h(Harness));
    await flush();
  });

  await click(host.querySelector(".model-trigger"));

  // Both same-driver tabs show distinct email labels, and only Personal shows its 16% quota.
  const personalTab = document.querySelector('[data-provider-tab="claude-personal"]');
  const workTab = document.querySelector('[data-provider-tab="claude-work"]');
  assert.match(personalTab?.textContent ?? "", /me@gmail\.com.*16%/);
  assert.match(workTab?.textContent ?? "", /me@acme\.com/);
  assert.doesNotMatch(workTab?.textContent ?? "", /%/);

  // Switch to Work tab and pick Opus 5.5 -> emits claude-work explicitly.
  await click(workTab);
  const workOpus = document.querySelector('[data-instance-id="claude-work"][data-model-slug="claude-opus-5-5"]');
  await click(workOpus);
  assert.equal(picked.at(-1)?.instanceId, "claude-work");
  assert.equal(picked.at(-1)?.model, "claude-opus-5-5");

  // The options footer names the account the effort applies to, and its pills write that account's effort.
  const footer = document.querySelector(".mp-options");
  assert.ok(footer);
  assert.equal(footer.querySelector(".model-account-tag")?.textContent, "me@acme.com");
  const high = [...footer.querySelectorAll<HTMLElement>('[role="radio"]')].find((el) => el.textContent === "High") ?? null;
  await click(high);
  assert.deepEqual(picked.at(-1), { instanceId: "claude-work", model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] });
  assert.equal(high?.getAttribute("aria-checked"), "true");
  assert.match(host.querySelector(".model-trigger")?.textContent ?? "", /Opus 5\.5.*High/);

  // Unknown selection ID preserves fallback slug text without silently rerouting.
  const fallbackEvents: unknown[] = [];
  await act(async () => {
    root.render(
      h(ModelLabel, {
        value: { instanceId: "removed-account", model: "custom-model-slug" },
      }),
    );
    await flush();
  });
  assert.equal(host.textContent, "custom-model-slug");
  assert.equal(fallbackEvents.length, 0);
});

test("ModelPicker reuses the shared normalized dashboard cache across opens with zero redundant HTTP fetches", async () => {
  const resetsAt = new Date(Date.now() + 4 * 3_600_000).toISOString();
  const dashboardCalls: string[] = [];
  const mockDashboard = {
    generatedAt: "2026-12-13T04:00:00Z",
    timeZone: "UTC",
    requestedDays: 30,
    ledgerSince: "2026-12-01T00:00:00Z",
    activeLab: "all",
    labs: [],
    providers: parseProviderUsageLimits({
      providers: [
        {
          instanceId: "claude-main",
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          usageLimits: { windows: [{ id: "session", label: "Session", usedPercent: 25, resetsAt }] },
        },
      ],
    }),
    accounts: { available: false, since: "2026-11-14", until: "2026-12-13", accounts: [], botTokens: 0, totalTokens: 0, totalCostUsd: 0, unpricedRecords: 0 },
    view: {},
    views: {},
  };

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    dashboardCalls.push(url);
    if (url.startsWith("/api/usage/dashboard")) {
      return new Response(JSON.stringify(mockDashboard), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const claude = { instanceId: "claude-main", driver: "claudeAgent", displayName: "Claude", enabled: true, status: "ready", models: claudeModels };
  useApp.setState({ auth: "ready", connection: "closed", offline: false, allProviders: [claude], providers: [claude] });

  // Closed picker triggers zero fetches.
  await act(async () => {
    root.render(h(ModelPicker, { value: { instanceId: "claude-main", model: "claude-opus-5-5" }, onChange: () => {} }));
    await flush();
  });
  assert.equal(dashboardCalls.length, 0);

  // Opening the picker fetches dashboard once and displays 75% left.
  await click(host.querySelector(".model-trigger"));
  assert.equal(dashboardCalls.length, 1);
  assert.match(document.body.textContent ?? "", /75% left/);
  assert.ok(peekCachedProviderLimits() !== null);

  // Closing and opening it again reuses the warm cache with ZERO extra fetches.
  await click(document.querySelector("[data-bot-modal] .bot-modal-dismiss"));
  assert.equal(document.querySelector("[data-bot-modal]"), null, "the panel closed");
  await click(host.querySelector(".model-trigger"));
  assert.equal(dashboardCalls.length, 1, "ModelPicker reuses shared dashboard cache");
  assert.match(document.body.textContent ?? "", /75% left/);

  // Pre-warming dashboard via days=30 also satisfies loadNormalizedProviderLimits with zero extra fetch.
  clearUsageDashboardCache();
  await fetchUsageDashboard({ lab: "all", days: 30 });
  const before = dashboardCalls.length;
  const normalized = await loadNormalizedProviderLimits();
  assert.equal(dashboardCalls.length, before);
  assert.equal(normalized.providers[0]?.id, "claude-main");
});

test("Remote-scoped ModelPicker reads remote machine providers/quotas only, never leaks local dashboard quotas or local sign-in", async () => {
  const localClaude = {
    instanceId: "claude-local",
    driver: "claudeAgent",
    displayName: "Claude (Local)",
    enabled: true,
    status: "ready",
    models: claudeModels,
  };
  useApp.setState({
    auth: "ready",
    connection: "closed",
    allProviders: [localClaude],
    providers: [localClaude],
  });

  const httpCalls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    httpCalls.push(String(input));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const remoteClient = environmentT3("remote-mac");
  const remoteResetsAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
  let emitStream: ((event: unknown) => void) | null = null;
  remoteClient.call = (async (tag: string) => {
    if (tag === "server.getConfig") {
      return {
        providers: [
          {
            instanceId: "remote-claude-pro",
            driver: "claudeAgent",
            displayName: "Claude (Mac Studio)",
            enabled: true,
            status: "ready",
            models: [
              { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
              { slug: "hidden-remote", name: "Hidden Remote" },
            ],
            usageLimits: {
              windows: [{ id: "weekly", label: "Weekly", usedPercent: 40, resetsAt: remoteResetsAt }],
            },
          },
          {
            instanceId: "remote-codex",
            driver: "codex",
            displayName: "Codex (Mac Studio)",
            enabled: true,
            status: "unavailable",
            auth: { status: "unauthenticated" },
            models: [],
          },
        ],
        settings: {
          providerModelPreferences: {
            "remote-claude-pro": { hiddenModels: ["hidden-remote"], modelOrder: [] },
          },
        },
      };
    }
    return {};
  }) as typeof remoteClient.call;
  remoteClient.stream = ((_tag: string, _payload: unknown, onItem: (item: unknown) => void) => {
    emitStream = onItem;
    return { cancel: () => {}, done: Promise.resolve(), live: () => true };
  }) as typeof remoteClient.stream;

  const scopedThread = threadKey({ environmentId: "remote-mac", threadId: "t-remote-1" });
  const picked: Array<{ instanceId: string; model: string }> = [];

  await act(async () => {
    root.render(
      h(ModelPicker, {
        value: { instanceId: "remote-claude-pro", model: "claude-opus-5-5" },
        threadId: scopedThread,
        onChange: (sel) => picked.push(sel),
      }),
    );
    await flush();
  });

  // Closed remote trigger must NOT fetch local dashboard or show local provider.
  assert.equal(httpCalls.filter((u) => u.includes("/api/usage/dashboard")).length, 0);
  assert.doesNotMatch(host.textContent ?? "", /Claude \(Local\)/);

  await click(host.querySelector(".model-trigger"));

  // Must NOT call local `/api/usage/dashboard` and must NOT show local providers or local "+ Add provider".
  assert.equal(httpCalls.filter((u) => u.includes("/api/usage/dashboard")).length, 0);
  assert.doesNotMatch(document.body.textContent ?? "", /Claude \(Local\)/);
  assert.doesNotMatch(document.body.textContent ?? "", /Add provider/);

  // Shows remote provider, remote quota (60% left), and respects remote hiddenModels.
  assert.match(document.body.textContent ?? "", /Claude \(Mac Studio\)/);
  assert.match(document.body.textContent ?? "", /60% left/);
  const rows = [...document.querySelectorAll(".model-row")].map((row) => row.textContent);
  assert.deepEqual(rows, ["Claude Opus 5.5"]);

  // A providerStatuses delta push without `settings` preserves remote providerModelPreferences.
  await act(async () => {
    emitStream?.({
      type: "providerStatuses",
      payload: {
        providers: [
          {
            instanceId: "remote-claude-pro",
            driver: "claudeAgent",
            displayName: "Claude (Mac Studio)",
            enabled: true,
            status: "ready",
            models: [
              { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
              { slug: "hidden-remote", name: "Hidden Remote" },
            ],
            usageLimits: {
              windows: [{ id: "weekly", label: "Weekly", usedPercent: 50, resetsAt: remoteResetsAt }],
            },
          },
          {
            instanceId: "remote-codex",
            driver: "codex",
            displayName: "Codex (Mac Studio)",
            enabled: true,
            status: "unavailable",
            auth: { status: "unauthenticated" },
            models: [],
          },
        ],
      },
    });
    await flush();
  });
  assert.match(document.body.textContent ?? "", /50% left/);
  assert.deepEqual([...document.querySelectorAll(".model-row")].map((row) => row.textContent), ["Claude Opus 5.5"]);

  // Remote unauthenticated tab shows remote sign-in hint and NO local Sign in button.
  await click(document.querySelector('[data-provider-tab="remote-codex"]'));
  assert.match(document.body.textContent ?? "", /Sign in on this machine to use this account/);
  assert.equal(document.querySelector('[data-provider-signin="remote-codex"]'), null);
});

test("all 8 shared/i18n catalogs validate cleanly with 100% key and placeholder parity and localize ModelPicker", async () => {
  const catalogs: ReadonlyArray<readonly [LocaleCode, MessageCatalog]> = [
    ["en", en],
    ["es", es],
    ["pt-BR", ptBR],
    ["fr", fr],
    ["de", de],
    ["ja", ja],
    ["zh-CN", zhCN],
    ["ko", ko],
  ];
  for (const [locale, catalog] of catalogs) {
    const result = validateCatalog(locale, catalog);
    assert.equal(result.ok, true, `catalog ${locale} has issues: ${JSON.stringify(result.issues)}`);
  }

  const claude = {
    instanceId: "claude-1",
    driver: "claudeAgent",
    displayName: "Claude",
    enabled: true,
    status: "unavailable",
    auth: { status: "unauthenticated" },
    models: [],
  };
  useApp.setState({ allProviders: [claude], providers: [] });

  await act(async () => {
    root.render(
      h(
        I18nProvider,
        { initialLocale: "es", loaders: { es: async () => es }, persist: false, syncDocument: false },
        h(ModelPicker, { value: null, onChange: () => {} }),
      ),
    );
    await flush();
  });

  assert.match(host.querySelector(".model-trigger")?.textContent ?? "", /Elige un modelo/);
  await click(host.querySelector(".model-trigger"));
  assert.match(document.body.textContent ?? "", /Requiere iniciar sesión/);
});
