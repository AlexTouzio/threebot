import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildUsageDashboard } from "../../server/usage-dashboard.mts";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
};

const window = domWindow(new Window({ url: "http://usage-dashboard.test" }));
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "SVGElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "requestAnimationFrame",
  "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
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
      name: "usage-dashboard-test-entry",
      resolveId: (id) => (id.endsWith("virtual:usage-dashboard-tests") ? "\0usage-dashboard-tests" : undefined),
      load: (id) =>
        id === "\0usage-dashboard-tests"
          ? `
            export { createElement, act } from "react";
            export { createRoot } from "react-dom/client";
            export {
              computeNiceAxis,
              buildStackedAreaPaths,
              formatPercent,
              formatCurrency,
            } from ${JSON.stringify(`${src}components/UsageDashboardCard.tsx`)};
            export { UsagePanel } from ${JSON.stringify(`${src}components/UsagePanel.tsx`)};
            export { ProviderUsageLimits, formatCountdown } from ${JSON.stringify(`${src}components/ProviderUsageLimits.tsx`)};
            export { resetT3Features } from ${JSON.stringify(`${src}lib/t3Extensions.ts`)};
            export { clearUsageDashboardCache } from ${JSON.stringify(`${src}lib/usageApi.ts`)};`
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: {
    ssr: "virtual:usage-dashboard-tests",
    write: false,
    rollupOptions: { output: { codeSplitting: false } },
  },
});

const dir = await mkdtemp(join(tmpdir(), "bot-usage-dashboard-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const {
  createElement: h,
  act,
  createRoot,
  UsagePanel,
  ProviderUsageLimits,
  formatCountdown,
  resetT3Features,
  clearUsageDashboardCache,
  computeNiceAxis,
  buildStackedAreaPaths,
  formatPercent,
  formatCurrency,
} = await import(pathToFileURL(file).href);

after(async () => {
  for (const c of channels) {
    c.port1.close();
    c.port2.close();
  }
  await window.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-11T12:00:00Z");

const multiLabDashboard = buildUsageDashboard({
  rows: [
    // Anthropic / Claude: 444k You + 556k Routines = 1,000,000 tokens
    { day: "2026-12-08", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, cached: 0, cacheWrite: 0, output: 20_000, turns: 3 },
    { day: "2026-12-09", bot: "chief", source: "routine", model: "claude-sonnet-4-5", input: 160_000, cached: 40_000, cacheWrite: 0, output: 20_000, turns: 5 },
    { day: "2026-12-10", bot: "scout", source: "you", model: "claude-opus-5-5", input: 280_000, cached: 0, cacheWrite: 0, output: 44_000, turns: 7 },
    { day: "2026-12-10", bot: "scribe", source: "routine", model: "claude-opus-5-5", input: 300_000, cached: 0, cacheWrite: 0, output: 36_000, turns: 6 },
    // OpenAI / Codex: 300k You + 100k Routines = 400,000 tokens
    { day: "2026-12-09", bot: "codex-bot", source: "you", model: "gpt-6.1-sol", input: 240_000, cached: 0, cacheWrite: 0, output: 60_000, turns: 4 },
    { day: "2026-12-11", bot: "chief", source: "routine", model: "codex-mini", input: 80_000, cached: 0, cacheWrite: 0, output: 20_000, turns: 2 },
  ],
  providerUsageLimits: {
    providers: [
      {
        instanceId: "claude-main",
        driver: "claudeAgent",
        displayName: "Claude",
        enabled: true,
        usageLimits: {
          windows: [
            { id: "weekly", label: "Weekly", usedPercent: 36, resetsAt: "2026-12-15T00:00:00Z" },
            { id: "5h", label: "Session", usedPercent: 18, resetsAt: "2026-12-11T16:00:00Z" },
          ],
        },
      },
      {
        instanceId: "codex-main",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        usageLimits: {
          windows: [
            { id: "weekly", label: "Weekly", usedPercent: 24, resetsAt: "2026-12-16T00:00:00Z" },
          ],
        },
      },
    ],
  },
  bots: [
    { slug: "scout", name: "Scout", color: "teal" },
    { slug: "chief", name: "Chief", color: "orange" },
    { slug: "scribe", name: "Scribe", color: "#ff309b" },
    { slug: "codex-bot", name: "Codex Reviewer", color: "violet" },
  ],
  timeZone: "UTC",
  now: NOW,
});

let root: any;
let host: HTMLElement;

beforeEach(() => {
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

const renderCard = async (props: Record<string, unknown>) => {
  const fetchDashboard = props.fetchDashboard ?? (async () => props.data);
  await act(async () => root.render(h(UsagePanel, { fetchDashboard, now: () => NOW })));
  if (props.defaultLab && props.defaultLab !== "all") {
    const tab = host.querySelector(`[data-lab-tab="${props.defaultLab}"]`);
    if (tab) await click(tab);
  }
};

const click = async (el: Element | null) => {
  assert.ok(el, "expected interactive element");
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
};

test("renders Grok-Bot style UsageDashboardCard with hero %, lab pills, reset badge, stacked bar, legend, and SVG stacked areas", async () => {
  await renderCard({ data: multiLabDashboard, defaultLab: "anthropic" });

  const card = host.querySelector<HTMLElement>('[data-usage-dashboard="ready"]');
  assert.ok(card, "card renders in ready state");
  assert.equal(card.dataset.usageMode, "percent");
  assert.equal(card.dataset.activeLab, "anthropic");

  // Hero figure & subtitle match Dec 8 - Dec 15 weekly window
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "36%");
  assert.match(host.querySelector('[data-usage-subtitle="true"]')?.textContent ?? "", /of your weekly limit · Dec 8 – Dec 15/);
  assert.equal(host.querySelector('[data-usage-reset-pill="true"]')?.textContent?.trim(), "Resets Dec 15");

  // Lab tabs only include active labs (All, Claude, Codex) — not Gemini/Grok/Other
  const tabs = [...host.querySelectorAll<HTMLButtonElement>("[data-lab-tab]")].map((el) => el.dataset.labTab);
  assert.deepEqual(tabs, ["all", "anthropic", "openai"]);
  assert.equal(host.querySelector('[data-lab-tab="anthropic"]')?.getAttribute("aria-selected"), "true");

  // Horizontal stacked progress bar shows blue You and amber Routines segments
  const youBar = host.querySelector<HTMLElement>('[data-usage-segment="you"]');
  const routineBar = host.querySelector<HTMLElement>('[data-usage-segment="routine"]');
  assert.ok(youBar && routineBar, "both source segments render in stacked bar");
  assert.match(youBar.getAttribute("style") ?? "", /#0a84ff|rgb\(10,\s*132,\s*255\)/i);
  assert.match(routineBar.getAttribute("style") ?? "", /#ff9f0a|rgb\(255,\s*159,\s*10\)/i);

  // Colored dot legend shows You 16% and Routines 20%
  const legendText = host.querySelector('[data-usage-legend="true"]')?.textContent ?? "";
  assert.match(legendText, /You/);
  assert.match(legendText, /16%/);
  assert.match(legendText, /Routines/);
  assert.match(legendText, /20%/);

  // Pure SVG stacked area chart has valid cubic paths, 2px top strokes, gradients, gridlines & date labels
  const areas = [...host.querySelectorAll<SVGPathElement>("[data-usage-area]")];
  const strokes = [...host.querySelectorAll<SVGPathElement>("[data-usage-stroke]")];
  assert.equal(areas.length, 2);
  assert.equal(strokes.length, 2);
  for (const area of areas) {
    const d = area.getAttribute("d") ?? "";
    assert.ok(d.startsWith("M") && d.includes("C") && d.endsWith("Z"), `valid closed cubic area path: ${d}`);
    assert.equal(d.includes("NaN"), false, "area path never contains NaN");
  }
  for (const stroke of strokes) {
    const d = stroke.getAttribute("d") ?? "";
    assert.ok(d.startsWith("M") && d.includes("C"), `valid top stroke path: ${d}`);
    assert.equal(stroke.getAttribute("stroke-width"), "2");
    assert.equal(d.includes("NaN"), false, "stroke path never contains NaN");
  }
  const xLabels = [...host.querySelectorAll("[data-usage-xlabel]")].map((el) => el.textContent?.trim());
  assert.equal(xLabels[0], "Dec 8");
  assert.equal(xLabels[xLabels.length - 1], "Dec 15");
});

const groupSelector = () => host.querySelector<HTMLSelectElement>('select[aria-label="Group usage by"]')!;
async function chooseGroup(value: string) {
  const selector = groupSelector();
  assert.ok([...selector.options].some(option => option.value === value));
  await act(async () => {
    selector.value = value;
    selector.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  assert.equal(selector.value, value);
}

test("switches cleanly between By source, By Bot (with real Bot accent colors), By lab, and Lab filter tabs", async () => {
  await renderCard({ data: multiLabDashboard, defaultLab: "all" });

  // Initially on All + By source -> combined 30%
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "30%");
  assert.equal(groupSelector().value, "source");

  // Switch to By Bot
  await chooseGroup("bot");
  assert.equal(groupSelector().value, "bot");
  const botLegendIds = [...host.querySelectorAll<HTMLElement>("[data-usage-legend-item]")].map((el) => el.dataset.usageLegendItem);
  assert.deepEqual(botLegendIds.sort(), ["chief", "codex-bot", "scout", "scribe"]);
  // Verify actual Threebot accent color on Scout (#1CC3B0 teal) and Scribe (#ff309b)
  const scoutDot = host.querySelector<HTMLElement>('[data-usage-dot="scout"]');
  const scribeDot = host.querySelector<HTMLElement>('[data-usage-dot="scribe"]');
  assert.match(scoutDot?.getAttribute("style") ?? "", /#1cc3b0|rgb\(28,\s*195,\s*176\)/i);
  assert.match(scribeDot?.getAttribute("style") ?? "", /#ff309b|rgb\(255,\s*48,\s*155\)/i);
  assert.equal(host.querySelectorAll("[data-usage-area]").length, 4);

  // Switch to By lab
  await chooseGroup("lab");
  assert.equal(groupSelector().value, "lab");
  const labLegendIds = [...host.querySelectorAll<HTMLElement>("[data-usage-legend-item]")].map((el) => el.dataset.usageLegendItem);
  assert.deepEqual(labLegendIds, ["anthropic", "openai"]);
  assert.equal(host.querySelectorAll("[data-usage-area]").length, 2);

  // Switch lab tab from All -> Codex
  await click(host.querySelector('[data-lab-tab="openai"]'));
  assert.equal(host.querySelector('[data-lab-tab="openai"]')?.getAttribute("aria-selected"), "true");
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "24%");
  assert.equal(host.querySelector('[data-usage-reset-pill="true"]')?.textContent?.trim(), "Resets Dec 16");

  // Switch back to By source on Codex tab
  await chooseGroup("source");
  assert.deepEqual(
    [...host.querySelectorAll<HTMLElement>("[data-usage-legend-item]")].map((el) => el.dataset.usageLegendItem),
    ["you", "routine"],
  );
});

test("shows interactive day breakdown tooltip on day hover/click", async () => {
  await renderCard({ data: multiLabDashboard, defaultLab: "anthropic" });
  assert.equal(host.querySelector('[data-usage-tooltip="true"]'), null, "tooltip hidden initially");

  const dec10 = host.querySelector('[data-usage-day="2026-12-10"]');
  assert.ok(dec10, "Dec 10 interactive target exists");
  await click(dec10);

  const tooltip = host.querySelector('[data-usage-tooltip="true"]');
  assert.ok(tooltip, "tooltip renders for active day");
  assert.match(tooltip.textContent ?? "", /Dec 10/);
  assert.match(tooltip.textContent ?? "", /You/);
  assert.match(tooltip.textContent ?? "", /Routines/);
  assert.ok(host.querySelector('[data-usage-hover-guide="true"]'), "vertical guide line renders");
});

test("renders graceful token/USD fallback mode when provider limits are absent", async () => {
  const fallbackDashboard = buildUsageDashboard({
    rows: [
      { day: "2026-12-09", bot: "scout", source: "you", model: "gemini-4-neon", input: 450_000, cached: 50_000, cacheWrite: 0, output: 100_000, turns: 4 },
      { day: "2026-12-10", bot: "ops", source: "routine", model: "grok-4.7", input: 320_000, cached: 0, cacheWrite: 0, output: 80_000, turns: 3 },
    ],
    providerUsageLimits: null,
    accounts: [
      { account: "Antigravity", input: 450_000, cached: 50_000, cacheWrite: 0, output: 100_000, costUsd: 2.4, unpricedRecords: 0 },
      { account: "Grok", input: 320_000, cached: 0, cacheWrite: 0, output: 80_000, costUsd: 1.6, unpricedRecords: 0 },
    ],
    timeZone: "UTC",
    now: NOW,
  });

  await renderCard({ data: fallbackDashboard });

  const card = host.querySelector<HTMLElement>('[data-usage-dashboard="ready"]');
  assert.equal(card?.dataset.usageMode, "tokens");
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "1.0M tokens");
  assert.match(host.querySelector('[data-usage-subtitle="true"]')?.textContent ?? "", /≈ \$4\.00/);
  assert.equal(host.querySelector('[data-usage-reset-pill="true"]'), null);

  // Relative % share shows 60% You / 40% Routines
  const legendText = host.querySelector('[data-usage-legend="true"]')?.textContent ?? "";
  assert.match(legendText, /60%/);
  assert.match(legendText, /40%/);

  // Stacked area SVG paths still render cleanly in token mode
  const areas = [...host.querySelectorAll<SVGPathElement>("[data-usage-area]")];
  assert.equal(areas.length, 2);
  for (const area of areas) {
    assert.equal((area.getAttribute("d") ?? "").includes("NaN"), false);
  }
});

test("chart axis and stacked area path builders handle edge cases cleanly", () => {
  assert.deepEqual(computeNiceAxis(0, "percent"), { max: 30, ticks: [0, 10, 20, 30] });
  assert.deepEqual(computeNiceAxis(26, "percent"), { max: 30, ticks: [0, 10, 20, 30] });
  const tokenAxis = computeNiceAxis(250_000, "tokens");
  assert.ok(tokenAxis.max >= 250_000 && tokenAxis.ticks[0] === 0);

  assert.equal(formatPercent(0), "0%");
  assert.equal(formatPercent(0.42), "0.4%");
  assert.equal(formatPercent(36.2), "36%");
  assert.equal(formatCurrency(0.004), "<$0.01");
  assert.equal(formatCurrency(4.2), "$4.20");

  // Single-day stacked area produces valid closed paths without NaN
  const single = buildStackedAreaPaths({
    slices: [
      {
        id: "you",
        label: "You",
        color: "#0a84ff",
        tokens: 1000,
        inputTokens: 800,
        cachedTokens: 0,
        outputTokens: 200,
        turns: 1,
        costUsd: null,
        sharePercent: 100,
        limitPercent: 12,
        dailyTokens: [1000],
        dailyLimitPercent: [12],
        dailySharePercent: [100],
      },
    ],
    dayCount: 1,
    mode: "percent",
    maxValue: 30,
    xAt: () => 200,
    yAt: (v) => 180 - (v / 30) * 160,
  });
  assert.equal(single.length, 1);
  assert.ok(single[0].areaPath.startsWith("M") && single[0].areaPath.endsWith("Z"));
  assert.equal(single[0].areaPath.includes("NaN"), false);
});

test("the Usage panel recovers cleanly on Retry without re-fetching when switching preloaded lab tabs", async () => {
  let calls = 0;
  const fetchDashboard = async () => {
    calls++;
    if (calls === 1) throw new Error("network down");
    return multiLabDashboard;
  };

  await renderCard({ fetchDashboard });
  assert.equal(calls, 1);
  assert.ok(host.querySelector('[data-usage-dashboard="error"]'), "renders error state on failed fetch");

  const retryBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Retry") ?? null;
  await click(retryBtn);
  assert.equal(calls, 2, "Retry fetches once without looping");
  assert.ok(host.querySelector('[data-usage-dashboard="ready"]'), "recovers into ready dashboard");

  // Switching to a preloaded lab tab uses cached `views` with zero extra network calls.
  await click(host.querySelector('[data-lab-tab="anthropic"]'));
  assert.equal(calls, 2);
  assert.equal(host.querySelector('[data-usage-hero="true"]')?.textContent?.trim(), "36%");
});

test("supports By model grouping, cache % & in/out token detail, ledgerSince note, and in/out day tooltips", async () => {
  const withLedgerSince = buildUsageDashboard({
    rows: [
      { day: "2026-12-09", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, cached: 300_000, cacheWrite: 50_000, output: 50_000, turns: 3 },
      { day: "2026-12-10", bot: "chief", source: "routine", model: "claude-sonnet-4-5", input: 80_000, cached: 100_000, cacheWrite: 0, output: 20_000, turns: 2 },
    ],
    providerUsageLimits: {
      providers: [
        {
          instanceId: "claude-main",
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          usageLimits: {
            windows: [{ id: "weekly", label: "Weekly", usedPercent: 84, resetsAt: "2026-12-15T00:00:00Z" }],
          },
        },
      ],
    },
    ledgerSince: "2026-12-09T06:00:00Z",
    timeZone: "UTC",
    now: NOW,
  });

  await renderCard({ data: withLedgerSince, defaultLab: "anthropic" });

  // Consistent >=80% warning badge on hero + cache % & in/out detail + Counting since note
  assert.match(host.querySelector('[data-usage-warning="true"]')?.textContent ?? "", /Almost used/);
  assert.match(host.querySelector('[data-usage-token-detail="true"]')?.textContent ?? "", /630k in · 70\.0k out · 57% from cache/);
  assert.match(host.querySelector('[data-usage-ledger-since="true"]')?.textContent ?? "", /Counting since Dec 9/);

  // Switch to By model and verify model slices + in/out legend detail
  await chooseGroup("model");
  assert.equal(groupSelector().value, "model");
  const modelIds = [...host.querySelectorAll<HTMLElement>("[data-usage-legend-item]")].map((el) => el.dataset.usageLegendItem);
  assert.deepEqual(modelIds, ["claude-opus-5-5", "claude-sonnet-4-5"]);
  const legendText = host.querySelector('[data-usage-legend="true"]')?.textContent ?? "";
  assert.match(legendText, /450k in · 50\.0k out/);
  assert.match(legendText, /180k in · 20\.0k out/);

  // Day tooltip includes in/out breakdown
  await click(host.querySelector('[data-usage-day="2026-12-09"]'));
  const tooltipText = host.querySelector('[data-usage-tooltip="true"]')?.textContent ?? "";
  assert.match(tooltipText, /450k in · 50\.0k out/);
});

test("unified UsagePanel renders one coherent dashboard, one range control, grouped limits with credits/links/warnings, and account comparison without duplicate fetches", async () => {
  resetT3Features();
  clearUsageDashboardCache();

  const requests: Array<{ lab: string; days: number; refresh?: boolean }> = [];
  let weeklyPct = 86;
  let resetCredits = 2;

  const makePayload = (days: number) =>
    buildUsageDashboard({
      rows: [
        { day: "2026-12-08", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, cached: 300_000, cacheWrite: 0, output: 40_000, turns: 4 },
        { day: "2026-12-10", bot: "chief", source: "routine", model: "gpt-6.1-sol", input: 120_000, cached: 0, cacheWrite: 0, output: 30_000, turns: 2 },
        { day: "2026-11-24", bot: "scout", source: "you", model: "claude-opus-5-5", input: 400_000, cached: 100_000, cacheWrite: 0, output: 50_000, turns: 5 },
      ],
      providerUsageLimits: {
        providers: [
          {
            instanceId: "claude-main",
            driver: "claudeAgent",
            displayName: "Claude",
            enabled: true,
            usageLimits: {
              checkedAt: "2026-12-11T11:50:00Z",
              windows: [
                { id: "5h", label: "Session", usedPercent: 34, resetsAt: "2026-12-11T14:00:00Z" },
                { id: "weekly", label: "Weekly", usedPercent: weeklyPct, resetsAt: "2026-12-15T00:00:00Z" },
              ],
              resetCredits: { availableCount: resetCredits },
              externalUsage: { url: "https://claude.ai/settings/usage" },
            },
          },
          {
            instanceId: "codex-main",
            driver: "codex",
            displayName: "Codex",
            enabled: true,
            usageLimits: {
              windows: [{ id: "weekly", label: "Weekly", usedPercent: 24, resetsAt: "2026-12-16T00:00:00Z" }],
            },
          },
          {
            instanceId: "local-ollama",
            driver: "opencode",
            displayName: "Local Ollama",
            enabled: true,
            usageLimits: { unavailable: { reason: "unsupported" }, windows: [] },
          },
        ],
      },
      accounts: [
        { account: "Claude", input: 200_000, cached: 800_000, cacheWrite: 0, output: 100_000, costUsd: 4.2, unpricedRecords: 2 },
        { account: "Codex", input: 120_000, cached: 0, cacheWrite: 0, output: 30_000, costUsd: 0.5, unpricedRecords: 0 },
      ],
      accountsAvailable: true,
      days,
      timeZone: "UTC",
      now: NOW,
    });

  const fetchDashboard = async (params: { lab: string; days: number; refresh?: boolean }) => {
    requests.push(params);
    return makePayload(params.days);
  };

  const resetCalls: string[] = [];
  const onResetCredit = async (instanceId: string) => {
    resetCalls.push(instanceId);
    weeklyPct = 0;
    resetCredits = 1;
    return { consumed: true, message: "Limit reset." };
  };

  await act(async () => {
    root.render(h(UsagePanel, { fetchDashboard, onResetCredit, now: () => NOW }));
    await Promise.resolve();
  });

  // Only ONE dashboard fetch on mount, ONE SVG chart, ONE Period control, and NO duplicate inline limitBars strip!
  assert.equal(requests.length, 1);
  assert.equal(requests[0].days, 7);
  assert.equal(host.querySelectorAll('[data-usage-chart="true"]').length, 1, "only one usage chart renders");
  assert.equal(host.querySelectorAll('[aria-label="Period"]').length, 1, "only one range control renders");
  assert.equal(host.querySelector('[data-usage-limit-bars="true"]'), null, "inline limit strip hidden inside UsagePanel to avoid duplicate bars");
  assert.equal(host.querySelectorAll('[data-provider-limits="full"]').length, 1, "one unified grouped limits section renders");
  assert.equal(host.querySelector('[data-provider-limits="compact"]'), null, "no duplicate compact ProviderUsageLimits inside UsagePanel");

  // Grouped Session & Weekly cards, consistent >=80% warning, external link, unavailable note, and reset credit button
  assert.ok(host.querySelector('[data-limit-card="Session limits"]'));
  assert.ok(host.querySelector('[data-limit-card="Weekly limits"]'));
  const weeklyRow = host.querySelector('[data-limit-row="claude-main:weekly"]');
  assert.match(weeklyRow?.textContent ?? "", /Almost used/);
  assert.equal(weeklyRow?.querySelector('[role="meter"]')?.getAttribute("data-usage-warning"), "true");
  const sessionRow = host.querySelector('[data-limit-row="claude-main:5h"]');
  assert.equal(sessionRow?.querySelector('[role="meter"]')?.getAttribute("data-usage-warning"), "false");

  const manageLink = host.querySelector<HTMLAnchorElement>('a[href="https://claude.ai/settings/usage"]');
  assert.ok(manageLink, "external Manage usage link preserved");
  assert.match(host.querySelector('[data-provider-note="local-ollama"]')?.textContent ?? "", /doesn't report usage limits/);
  assert.equal(host.querySelectorAll('[data-reset-credit="claude-main"]').length, 1, "reset credit button shown once per provider");

  // Account comparison renders directly from dashboard payload without extra fetches
  const accounts = host.querySelector<HTMLDetailsElement>("details:has([data-usage-accounts])")!;
  assert.equal(accounts.open, false);
  await click(accounts.querySelector("summary"));
  assert.equal(accounts.open, true);
  const accountsText = host.querySelector('[data-usage-accounts="ready"]')?.textContent ?? "";
  assert.match(accountsText, /Claude/);
  assert.match(accountsText, /≈ \$4\.20/);
  assert.match(accountsText, /Bots used/);
  assert.match(accountsText, /2 records have no price/);

  // Switching lab tabs & By model grouping performs ZERO extra fetches
  await click(host.querySelector('[data-lab-tab="anthropic"]'));
  await chooseGroup("model");
  assert.equal(requests.length, 1);

  // Clicking "Use a reset credit" triggers reset action and ONE refresh fetch
  await click(host.querySelector('[data-reset-credit="claude-main"]'));
  assert.deepEqual(resetCalls, ["claude-main"]);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].refresh, true);
  assert.match(host.textContent ?? "", /Limit reset\./);
  assert.match(host.querySelector('[data-reset-credit="claude-main"]')?.textContent ?? "", /1 left/);

  // Switching range from 7 days -> 30 days fetches days=30 once and updates hero to token mode
  await click(host.querySelector('[data-usage-range="30"]'));
  assert.equal(requests.length, 3);
  assert.equal(requests[2].days, 30);
  assert.equal(host.querySelector('[data-usage-dashboard="ready"]')?.getAttribute("data-usage-mode"), "tokens");

  // Unavailable account totals degrade cleanly with status message
  const unavailablePayload = buildUsageDashboard({ rows: [], accounts: null, accountsAvailable: false, timeZone: "UTC", now: NOW });
  await act(async () => {
    root.render(h(UsagePanel, { fetchDashboard: async () => unavailablePayload, now: () => NOW }));
    await Promise.resolve();
  });
  assert.match(
    host.querySelector('[data-usage-accounts="unavailable"]')?.textContent ?? "",
    /Totals for all use aren't available on this connection\./,
  );
});

test("compact ProviderUsageLimits (Models settings view) uses consistent 80% warning, single reset button per provider, external link, and graceful unsupported credit fallback", async () => {
  resetT3Features();
  assert.equal(formatCountdown(90 * 60_000), "1h 30m");

  let loadCalls = 0;
  const providers = [
    {
      id: "claude-main",
      name: "Claude",
      driver: "claudeAgent",
      lab: "anthropic" as const,
      windows: [
        { id: "5h", label: "Session", kind: "session" as const, usedPercent: 25, resetsAt: "2026-12-11T14:00:00Z", startsAt: null, windowDays: null },
        { id: "weekly", label: "Weekly", kind: "weekly" as const, usedPercent: 82, resetsAt: "2026-12-15T00:00:00Z", startsAt: null, windowDays: 7 },
      ],
      checkedAt: "2026-12-11T11:55:00Z",
      unavailable: false,
      resetCredits: 2,
      externalUrl: "https://claude.ai/settings/usage",
    },
  ];

  // 1. Standalone compact mode with custom loader & unsupported reset credit (older T3 501)
  await act(async () => {
    root.render(
      h(ProviderUsageLimits, {
        refreshMs: 0,
        now: () => NOW,
        loadProviders: async () => {
          loadCalls++;
          return { supported: true, providers };
        },
        onResetCredit: async () => ({
          consumed: false,
          unsupported: true,
          message: "This T3 Code doesn't have Use a limit reset credit yet.",
        }),
      }),
    );
    await Promise.resolve();
  });

  assert.equal(loadCalls, 1);
  const compact = host.querySelector('[data-provider-limits="compact"]');
  assert.ok(compact, "compact mode renders");

  // Consistent 80% warning on weekly (82%) — previously ProviderUsageLimits only warned at 90%!
  const weeklyWin = host.querySelector('[data-limit-window="claude-main:weekly"]');
  assert.match(weeklyWin?.textContent ?? "", /Almost used/);
  assert.equal(weeklyWin?.querySelector('[role="meter"]')?.getAttribute("data-usage-warning"), "true");
  const sessionWin = host.querySelector('[data-limit-window="claude-main:5h"]');
  assert.equal(sessionWin?.querySelector('[role="meter"]')?.getAttribute("data-usage-warning"), "false");

  // Single reset credit button per provider (not duplicated per window) + Manage usage link
  assert.equal(host.querySelectorAll('[data-reset-credit="claude-main"]').length, 1);
  assert.ok(host.querySelector('a[href="https://claude.ai/settings/usage"]'));

  // Clicking reset credit on older T3 degrades gracefully to read-only credit note without crashing or refetching
  await click(host.querySelector('[data-reset-credit="claude-main"]'));
  assert.equal(loadCalls, 1, "unsupported reset credit does not loop refreshes");
  assert.equal(host.querySelector('[data-reset-credit="claude-main"]'), null, "button replaced by static note when unsupported");
  assert.match(host.textContent ?? "", /2 reset credits available/);

  // 2. Empty/unavailable providers render nothing (preserving `empty:hidden` in Settings → Models)
  await act(async () => {
    root.render(h(ProviderUsageLimits, { providers: [], compact: true }));
    await Promise.resolve();
  });
  assert.equal(host.innerHTML, "", "compact view renders null when no active windows exist");
});
