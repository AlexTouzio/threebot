import assert from "node:assert/strict";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { test } from "node:test";
import type { UsageRow } from "./bot-usage.mts";
import { createUsageDashboardRoutes, USAGE_SUMMARY_DENIED_TTL_MS } from "./routes/usage-dashboard.mts";
import {
  buildUsageDashboard,
  classifyModelLab,
  classifyProviderLab,
  parseLabFilter,
  parseProviderUsageLimits,
  SOURCE_META,
  type UsageDashboardResponse,
} from "./usage-dashboard.mts";

const NOW = Date.parse("2026-12-11T12:00:00Z");

const row = (over: Partial<UsageRow> = {}): UsageRow => ({
  day: "2026-12-10",
  bot: "scout",
  source: "you",
  model: "claude-opus-5-5",
  input: 0,
  cached: 0,
  cacheWrite: 0,
  output: 0,
  turns: 1,
  ...over,
});

type MockResponse = ServerResponse & {
  status: number;
  body: unknown;
  headers: OutgoingHttpHeaders;
};

function makeReq(method: string, rawUrl: string): { req: IncomingMessage; res: MockResponse; url: URL } {
  const req = { method, url: rawUrl, headers: {} } as IncomingMessage;
  const res = { status: 0, body: undefined, headers: {} } as MockResponse;
  const url = new URL(rawUrl, "http://threebot.test");
  return { req, res, url };
}

test("classifyModelLab maps claude*, gemini*, gpt*/codex, grok*, and unknown models accurately", () => {
  // Anthropic / Claude
  assert.equal(classifyModelLab("claude-opus-5-5"), "anthropic");
  assert.equal(classifyModelLab("claude-sonnet-4-5-20250929"), "anthropic");
  assert.equal(classifyModelLab("claude4"), "anthropic");
  assert.equal(classifyModelLab("anthropic/claude-haiku-4"), "anthropic");
  assert.equal(classifyModelLab("fable-5.2"), "anthropic");

  // Google / Gemini
  assert.equal(classifyModelLab("gemini-4-neon"), "google");
  assert.equal(classifyModelLab("gemini-2.5-pro"), "google");
  assert.equal(classifyModelLab("google/gemini-2.0-flash"), "google");
  assert.equal(classifyModelLab("vertex/gemini-3"), "google");
  assert.equal(classifyModelLab("antigravity-pro"), "google");

  // OpenAI / Codex
  assert.equal(classifyModelLab("gpt-6.1-sol"), "openai");
  assert.equal(classifyModelLab("gpt-5"), "openai");
  assert.equal(classifyModelLab("gpt4o"), "openai");
  assert.equal(classifyModelLab("codex-mini"), "openai");
  assert.equal(classifyModelLab("openai/codex"), "openai");
  assert.equal(classifyModelLab("o3-mini"), "openai");

  // xAI / Grok
  assert.equal(classifyModelLab("grok-4.7"), "xai");
  assert.equal(classifyModelLab("grok3"), "xai");
  assert.equal(classifyModelLab("x-ai/grok-code-fast"), "xai");
  assert.equal(classifyModelLab("xai:grok-4"), "xai");

  // Other / unknown
  assert.equal(classifyModelLab("deepseek-r1"), "other");
  assert.equal(classifyModelLab("llama-3.3-70b"), "other");
  assert.equal(classifyModelLab("unknown"), "other");
  assert.equal(classifyModelLab("multiple"), "other");
  assert.equal(classifyModelLab(""), "other");
  assert.equal(classifyModelLab(null), "other");
});

test("classifyProviderLab and parseLabFilter handle drivers, display names, aliases, and invalid inputs", () => {
  assert.equal(classifyProviderLab({ driver: "claudeAgent", displayName: "Work" }), "anthropic");
  assert.equal(classifyProviderLab({ driver: "antigravity", displayName: "Antigravity" }), "google");
  assert.equal(classifyProviderLab({ driver: "codex", displayName: "Codex" }), "openai");
  assert.equal(classifyProviderLab({ driver: "grok", displayName: "Grok" }), "xai");
  assert.equal(classifyProviderLab({ driver: "cursor", displayName: "Grok Build" }), "xai");
  assert.equal(classifyProviderLab({ driver: "opencode", displayName: "Local Ollama" }), "other");

  assert.equal(parseLabFilter(null), "all");
  assert.equal(parseLabFilter(""), "all");
  assert.equal(parseLabFilter("ALL"), "all");
  assert.equal(parseLabFilter("claude"), "anthropic");
  assert.equal(parseLabFilter("anthropic"), "anthropic");
  assert.equal(parseLabFilter("gemini"), "google");
  assert.equal(parseLabFilter("google"), "google");
  assert.equal(parseLabFilter("codex"), "openai");
  assert.equal(parseLabFilter("gpt"), "openai");
  assert.equal(parseLabFilter("grok"), "xai");
  assert.equal(parseLabFilter("x-ai"), "xai");
  assert.equal(parseLabFilter("other"), "other");
  assert.equal(parseLabFilter("invalid-lab"), null);
});

test("parseProviderUsageLimits decodes T3 config & providerUsageLimits safely and drops disabled or malformed records", () => {
  const parsed = parseProviderUsageLimits({
    providers: [
      {
        instanceId: "claude-main",
        driver: "claudeAgent",
        displayName: "Claude",
        enabled: true,
        usageLimits: {
          checkedAt: "2026-12-11T11:55:00Z",
          windows: [
            { id: "5h", label: "Session", usedPercent: 14, resetsAt: "2026-12-11T16:00:00Z" },
            { id: "weekly", label: "Weekly", usedPercent: 36, resetsAt: "2026-12-15T00:00:00Z" },
            { id: "bad", label: "Corrupt", usedPercent: 999 },
          ],
          resetCredits: { availableCount: 2 },
          externalUsage: { url: "javascript:alert(1)" },
        },
      },
      {
        instanceId: "disabled-codex",
        driver: "codex",
        displayName: "Codex",
        enabled: false,
        usageLimits: {
          windows: [{ id: "weekly", label: "Weekly", usedPercent: 95 }],
        },
      },
    ],
  });

  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.lab, "anthropic");
  assert.equal(parsed[0]!.windows.length, 2);
  assert.equal(parsed[0]!.windows[0]!.kind, "session");
  assert.equal(parsed[0]!.windows[1]!.kind, "weekly");
  assert.equal(parsed[0]!.windows[1]!.usedPercent, 36);
  assert.equal(parsed[0]!.resetCredits, 2);
  assert.equal(parsed[0]!.externalUrl, null);

  // Also supports direct `providerUsageLimits` keyed object and ignores garbage input.
  const direct = parseProviderUsageLimits({
    providerUsageLimits: {
      gemini_work: {
        driver: "antigravity",
        displayName: "Antigravity",
        windows: [{ id: "weekly", label: "Weekly", percent: 22, resetsAt: "2026-12-15T00:00:00Z" }],
      },
    },
  });
  assert.equal(direct.length, 1);
  assert.equal(direct[0]!.lab, "google");
  assert.equal(direct[0]!.windows[0]!.usedPercent, 22);

  // Also supports flat `ProviderUsageLimit[]` / `{ limits: [...] }` from `t3-extended-rpc.mts` (`server.getProviderUsageLimits`).
  const extended = parseProviderUsageLimits({
    limits: [
      { instanceId: "claude-work", label: "Claude", window: "weekly", used: 36, limit: 100, fraction: 0.36, resetsAt: "2026-12-15T00:00:00Z", resetCredits: 1 },
      { instanceId: "claude-work", label: "Claude", window: "5h", used: 12, limit: 100, fraction: 0.12, resetsAt: "2026-12-11T16:00:00Z", resetCredits: 1 },
      { instanceId: "codex", label: "Codex", window: "weekly", used: 24, limit: 100, fraction: null, resetsAt: "2026-12-16T00:00:00Z", resetCredits: 0 },
    ],
  });
  assert.equal(extended.length, 2);
  assert.equal(extended[0]!.lab, "anthropic");
  assert.equal(extended[0]!.windows.length, 2);
  assert.equal(extended[0]!.windows[0]!.usedPercent, 36);
  assert.equal(extended[0]!.windows[1]!.kind, "session");
  assert.equal(extended[1]!.lab, "openai");
  assert.equal(extended[1]!.windows[0]!.usedPercent, 24);

  assert.deepEqual(parseProviderUsageLimits(null), []);
  assert.deepEqual(parseProviderUsageLimits({ providers: "bad" }), []);
});

test("scales local You/Routines and per-Bot usage into exact weekly limit percentages over T3 reset window", () => {
  const rows: UsageRow[] = [
    // Day 2026-12-08: 100k You (scout), 150k Routine (chief)
    row({ day: "2026-12-08", bot: "scout", source: "you", model: "claude-opus-5-5", input: 80_000, output: 20_000 }),
    row({ day: "2026-12-08", bot: "chief", source: "routine", model: "claude-sonnet-4-5", input: 100_000, cached: 30_000, output: 20_000 }),
    // Day 2026-12-10: 344k You (scout), 406k Routine (scribe) -> total 1,000,000 tokens
    row({ day: "2026-12-10", bot: "scout", source: "you", model: "claude-opus-5-5", input: 300_000, output: 44_000 }),
    row({ day: "2026-12-10", bot: "scribe", source: "routine", model: "claude-opus-5-5", input: 356_000, output: 50_000 }),
    // Out-of-window row before Dec 8 must be excluded
    row({ day: "2026-12-05", bot: "scout", source: "you", model: "claude-opus-5-5", input: 500_000, output: 100_000 }),
  ];

  const dashboard = buildUsageDashboard({
    rows,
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
            ],
          },
        },
      ],
    },
    bots: [
      { slug: "scout", name: "Scout", color: "teal" },
      { slug: "chief", name: "Chief", color: "orange" },
      { slug: "scribe", name: "Scribe", color: "#ff309b" },
    ],
    timeZone: "UTC",
    now: NOW,
  });

  // Uses T3's Dec 8 - Dec 15 weekly reset window!
  assert.equal(dashboard.view.windowMode, "provider_reset");
  assert.equal(dashboard.view.since, "2026-12-08");
  assert.equal(dashboard.view.until, "2026-12-15");
  assert.equal(dashboard.view.days[0], "2026-12-08");
  assert.equal(dashboard.view.days[dashboard.view.days.length - 1], "2026-12-15");
  assert.equal(dashboard.view.hasLimit, true);
  assert.equal(dashboard.view.limitPercent, 36);
  assert.equal(dashboard.view.totalTokens, 1_000_000);

  // Only active lab (Anthropic) + All appear in labs; Google/OpenAI/xAI/Other are omitted.
  assert.deepEqual(dashboard.labs.map((t) => t.id), ["all", "anthropic"]);

  // By source: You = 44.4% * 36 = 15.98%, Routines = 55.6% * 36 = 20.02%
  const bySource = dashboard.view.groups.source;
  assert.deepEqual(bySource.slices.map((s) => s.id), ["you", "routine"]);
  assert.equal(bySource.slices[0]!.color, SOURCE_META.you.color);
  assert.equal(bySource.slices[1]!.color, SOURCE_META.routine.color);
  assert.equal(bySource.slices[0]!.limitPercent, 15.98);
  assert.equal(bySource.slices[1]!.limitPercent, 20.02);
  assert.equal(
    Math.round((bySource.slices[0]!.limitPercent! + bySource.slices[1]!.limitPercent!) * 100) / 100,
    36,
  );
  // Daily points on Dec 8 (index 0): You = 10% * 36 = 3.6%, Routine = 15% * 36 = 5.4%, total = 9%
  assert.equal(bySource.slices[0]!.dailyLimitPercent![0], 3.6);
  assert.equal(bySource.slices[1]!.dailyLimitPercent![0], 5.4);
  assert.equal(bySource.dailyTotalLimitPercent![0], 9);
  // Daily points on Dec 10 (index 2): total = 75% * 36 = 27%
  assert.equal(bySource.dailyTotalLimitPercent![2], 27);

  // By Bot uses real Threebot accent colors from bot metadata!
  const byBot = dashboard.view.groups.bot;
  assert.deepEqual(byBot.slices.map((s) => s.id), ["scout", "scribe", "chief"]);
  assert.equal(byBot.slices[0]!.label, "Scout");
  assert.equal(byBot.slices[0]!.color, "#1CC3B0"); // teal
  assert.equal(byBot.slices[1]!.label, "Scribe");
  assert.equal(byBot.slices[1]!.color, "#ff309b"); // custom hex
  assert.equal(byBot.slices[2]!.label, "Chief");
  assert.equal(byBot.slices[2]!.color, "#FF6700"); // orange
});

test("combines multiple limited labs cleanly while preserving exact per-lab views and filtering out inactive labs", () => {
  const rows: UsageRow[] = [
    row({ day: "2026-12-09", bot: "scout", source: "you", model: "claude-opus-5-5", input: 50_000, output: 50_000 }),
    row({ day: "2026-12-10", bot: "scout", source: "routine", model: "claude-opus-5-5", input: 50_000, output: 50_000 }),
    row({ day: "2026-12-10", bot: "codex-bot", source: "you", model: "gpt-6.1-sol", input: 300_000, output: 100_000 }),
  ];

  const dashboard = buildUsageDashboard({
    rows,
    providerUsageLimits: {
      providers: [
        {
          instanceId: "claude",
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 36, resetsAt: "2026-12-15T00:00:00Z" }] },
        },
        {
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 24, resetsAt: "2026-12-16T00:00:00Z" }] },
        },
      ],
    },
    timeZone: "UTC",
    now: NOW,
  });

  // Only All, Anthropic, OpenAI are shown (Google, xAI, Other hidden automatically).
  assert.deepEqual(dashboard.labs.map((t) => t.id), ["all", "anthropic", "openai"]);

  // Combined All view: (36 + 24) / 2 = 30% -> Anthropic contributes 18%, OpenAI contributes 12%.
  assert.equal(dashboard.view.hasLimit, true);
  assert.equal(dashboard.view.limitPercent, 30);
  const byLab = dashboard.view.groups.lab.slices;
  assert.deepEqual(byLab.map((s) => [s.id, s.limitPercent]), [
    ["anthropic", 18],
    ["openai", 12],
  ]);

  // Individual lab views keep their exact weekly caps and reset dates.
  const anthropic = dashboard.views.anthropic!;
  assert.equal(anthropic.limitPercent, 36);
  assert.equal(anthropic.until, "2026-12-15");
  assert.deepEqual(anthropic.groups.source.slices.map((s) => [s.id, s.limitPercent]), [
    ["you", 18],
    ["routine", 18],
  ]);

  const openai = dashboard.views.openai!;
  assert.equal(openai.limitPercent, 24);
  assert.equal(openai.until, "2026-12-16");
  assert.deepEqual(openai.groups.source.slices.map((s) => [s.id, s.limitPercent]), [
    ["you", 24],
  ]);
});

test("falls back gracefully to token/USD totals and relative % share when T3 limits are absent", () => {
  const rows: UsageRow[] = [
    row({ day: "2026-12-09", bot: "scout", source: "you", model: "gemini-4-neon", input: 400_000, output: 100_000 }),
    row({ day: "2026-12-10", bot: "ops", source: "routine", model: "grok-4.7", input: 300_000, output: 200_000 }),
  ];

  const dashboard = buildUsageDashboard({
    rows,
    providerUsageLimits: null,
    accounts: [
      { account: "Antigravity", input: 400_000, cached: 0, cacheWrite: 0, output: 100_000, costUsd: 2.5, unpricedRecords: 0 },
      { account: "Grok", input: 300_000, cached: 0, cacheWrite: 0, output: 200_000, costUsd: 1.5, unpricedRecords: 0 },
    ],
    timeZone: "UTC",
    now: NOW,
  });

  assert.equal(dashboard.view.windowMode, "rolling");
  assert.equal(dashboard.view.days.length, 7);
  assert.equal(dashboard.view.hasLimit, false);
  assert.equal(dashboard.view.limitPercent, null);
  assert.equal(dashboard.view.totalTokens, 1_000_000);
  assert.equal(dashboard.view.costUsd, 4);

  const bySource = dashboard.view.groups.source;
  assert.equal(bySource.dailyTotalLimitPercent, null);
  assert.deepEqual(bySource.slices.map((s) => [s.id, s.sharePercent, s.limitPercent]), [
    ["you", 50, null],
    ["routine", 50, null],
  ]);
  assert.deepEqual(dashboard.labs.map((t) => t.id), ["all", "google", "xai"]);
});

test("handles provider limits with zero local Bot turns without NaN or errors", () => {
  const dashboard = buildUsageDashboard({
    rows: [],
    providerUsageLimits: {
      providers: [
        {
          instanceId: "claude",
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 42, resetsAt: "2026-12-15T00:00:00Z" }] },
        },
      ],
    },
    timeZone: "UTC",
    now: NOW,
  });

  assert.equal(dashboard.view.hasLimit, true);
  assert.equal(dashboard.view.limitPercent, 42);
  assert.equal(dashboard.view.totalTokens, 0);
  assert.deepEqual(dashboard.view.groups.source.slices, []);
  assert.ok(dashboard.view.groups.source.dailyTotalLimitPercent?.every((v) => Number.isFinite(v)));
});

test("createUsageDashboardRoutes serves GET /api/usage/dashboard, caches T3 RPC calls, validates params, and degrades on RPC failures", async () => {
  let providerCalls = 0;
  let summaryCalls = 0;
  let clock = NOW;

  const routes = createUsageDashboardRoutes({
    now: () => clock,
    cacheTtlMs: 30_000,
    getTimeZone: async () => "UTC",
    readUsageRows: async () => ({
      since: "2026-11-12",
      until: "2026-12-11",
      timeZone: "UTC",
      ledgerSince: "2026-11-12T00:00:00Z",
      days: ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"],
      rows: [
        row({ day: "2026-12-08", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, output: 20_000 }),
        row({ day: "2026-12-10", bot: "scout", source: "routine", model: "claude-opus-5-5", input: 160_000, output: 20_000 }),
      ],
    }),
    listBots: async () => [{ slug: "scout", name: "Scout", color: "violet" }],
    readProviderUsageLimits: async () => {
      providerCalls++;
      return {
        providers: [
          {
            instanceId: "claude",
            driver: "claudeAgent",
            displayName: "Claude",
            enabled: true,
            usageLimits: { windows: [{ id: "weekly", label: "Weekly", usedPercent: 30, resetsAt: "2026-12-15T00:00:00Z" }] },
          },
        ],
      };
    },
    readUsageSummary: async () => {
      summaryCalls++;
      return { buckets: [{ provider: "claude", totals: { uncachedInputTokens: 260_000, outputTokens: 40_000 }, costUsd: 3 }] };
    },
    send: (res, status, body, headers = {}) => {
      Object.assign(res, { status, body, headers });
    },
  });

  // 1. Standard GET with lab & days params
  const req1 = makeReq("GET", "/api/usage/dashboard?lab=claude&days=7");
  assert.equal(await routes.handle(req1.req, req1.res, req1.url), true);
  assert.equal(req1.res.status, 200);
  assert.equal(req1.res.headers["cache-control"], "no-store");
  const payload1 = req1.res.body as UsageDashboardResponse;
  assert.equal(payload1.activeLab, "anthropic");
  assert.equal(payload1.view.limitPercent, 30);
  assert.equal(payload1.view.groups.source.slices[0]!.limitPercent, 12); // 120k / 300k * 30%
  assert.equal(payload1.view.groups.source.slices[1]!.limitPercent, 18); // 180k / 300k * 30%
  assert.equal(payload1.view.groups.bot.slices[0]!.color, "#9159FE"); // violet

  // 2. Rapid follow-up hits cache (zero wasted T3 RPC calls!)
  const req2 = makeReq("GET", "/api/usage/dashboard?lab=all&days=7");
  assert.equal(await routes.handle(req2.req, req2.res, req2.url), true);
  assert.equal(req2.res.status, 200);
  assert.equal(providerCalls, 1);
  assert.equal(summaryCalls, 1);

  // 3. Invalid params and methods
  const badLab = makeReq("GET", "/api/usage/dashboard?lab=nope");
  assert.equal(await routes.handle(badLab.req, badLab.res, badLab.url), true);
  assert.equal(badLab.res.status, 400);

  const badDays = makeReq("GET", "/api/usage/dashboard?days=999");
  assert.equal(await routes.handle(badDays.req, badDays.res, badDays.url), true);
  assert.equal(badDays.res.status, 400);

  const badMethod = makeReq("POST", "/api/usage/dashboard");
  assert.equal(await routes.handle(badMethod.req, badMethod.res, badMethod.url), true);
  assert.equal(badMethod.res.status, 405);

  const unrelated = makeReq("GET", "/api/usage/bots");
  assert.equal(await routes.handle(unrelated.req, unrelated.res, unrelated.url), false);

  // 4. Failing T3 RPCs degrade silently into token-only fallback with HTTP 200
  const failingRoutes = createUsageDashboardRoutes({
    now: () => clock,
    getTimeZone: async () => "UTC",
    readUsageRows: async () => ({
      since: "2026-12-05",
      until: "2026-12-11",
      timeZone: "UTC",
      ledgerSince: "2026-12-01T00:00:00Z",
      days: ["2026-12-10"],
      rows: [row({ day: "2026-12-10", bot: "scout", source: "you", model: "gemini-4-neon", input: 50_000, output: 10_000 })],
    }),
    readProviderUsageLimits: async () => {
      throw new Error("T3 offline");
    },
    readUsageSummary: async () => {
      throw new Error("T3 unsupported");
    },
    send: (res, status, body, headers = {}) => {
      Object.assign(res, { status, body, headers });
    },
  });
  const degraded = makeReq("GET", "/api/usage/dashboard?days=7");
  assert.equal(await failingRoutes.handle(degraded.req, degraded.res, degraded.url), true);
  assert.equal(degraded.res.status, 200);
  const degradedPayload = degraded.res.body as UsageDashboardResponse;
  assert.equal(degradedPayload.view.hasLimit, false);
  assert.equal(degradedPayload.view.totalTokens, 60_000);
  assert.equal(degradedPayload.view.groups.source.slices[0]!.sharePercent, 100);
  assert.equal(degradedPayload.accounts.available, false);
  assert.equal(degradedPayload.accounts.botTokens, 60_000);
});

test("groups usage by model, preserves cache/in-out breakdown, folds tail models into Other, and aligns 30-day rolling mode", () => {
  const rows: UsageRow[] = [
    row({ day: "2026-12-08", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, cached: 300_000, cacheWrite: 50_000, output: 50_000, turns: 3 }),
    row({ day: "2026-12-09", bot: "scout", source: "routine", model: "claude-sonnet-4-5", input: 80_000, cached: 100_000, cacheWrite: 0, output: 20_000, turns: 2 }),
    row({ day: "2026-12-10", bot: "ops", source: "you", model: "gpt-6.1-sol", input: 90_000, cached: 0, cacheWrite: 0, output: 10_000, turns: 1 }),
    row({ day: "2026-12-10", bot: "ops", source: "you", model: "gemini-4-neon", input: 40_000, output: 10_000 }),
    row({ day: "2026-12-10", bot: "ops", source: "you", model: "grok-4.7", input: 30_000, output: 10_000 }),
    row({ day: "2026-12-10", bot: "ops", source: "you", model: "deepseek-r1", input: 20_000, output: 5_000 }),
    row({ day: "2026-12-10", bot: "ops", source: "you", model: "llama-3.3-70b", input: 10_000, output: 2_000 }),
    row({ day: "2026-11-25", bot: "scout", source: "you", model: "claude-opus-5-5", input: 200_000, cached: 100_000, output: 50_000, turns: 4 }),
  ];

  const weekly = buildUsageDashboard({
    rows,
    providerUsageLimits: {
      providers: [
        {
          instanceId: "claude-main",
          driver: "claudeAgent",
          displayName: "Claude",
          enabled: true,
          usageLimits: {
            windows: [
              { id: "weekly", label: "Weekly", usedPercent: 84, resetsAt: "2026-12-15T00:00:00Z" },
              { id: "5h", label: "Session", usedPercent: 40, resetsAt: "2026-12-11T16:00:00Z" },
            ],
          },
        },
      ],
    },
    accounts: [
      { account: "Claude", input: 180_000, cached: 400_000, cacheWrite: 50_000, output: 70_000, costUsd: 4.5, unpricedRecords: 1 },
      { account: "Codex", input: 90_000, cached: 0, cacheWrite: 0, output: 10_000, costUsd: 0.75, unpricedRecords: 0 },
    ],
    days: 7,
    timeZone: "UTC",
    now: NOW,
  });

  // Model grouping keeps top 6 models and folds the 7th into "Other" with exact in/out & cache arrays.
  const models = weekly.view.groups.model!;
  assert.equal(models.slices.length, 7);
  assert.equal(models.slices[0]!.id, "claude-opus-5-5");
  assert.equal(models.slices[0]!.inputTokens, 450_000);
  assert.equal(models.slices[0]!.uncachedInputTokens, 100_000);
  assert.equal(models.slices[0]!.cachedTokens, 300_000);
  assert.equal(models.slices[0]!.cacheWriteTokens, 50_000);
  assert.equal(models.slices[0]!.outputTokens, 50_000);
  assert.equal(models.slices[0]!.dailyInputTokens![0], 450_000);
  assert.equal(models.slices[0]!.dailyOutputTokens![0], 50_000);
  assert.equal(models.slices[6]!.id, "other");
  assert.equal(models.slices[6]!.tokens, 12_000);

  // Anthropic view filters models to Claude models only and reports consistent >=80% warning.
  const claude = weekly.views.anthropic!;
  assert.deepEqual(claude.groups.model!.slices.map((s) => s.id), ["claude-opus-5-5", "claude-sonnet-4-5"]);
  assert.equal(claude.cachePercent, Math.round((400_000 / 700_000) * 100));
  assert.equal(claude.limitBars.find((b) => b.windowId === "weekly")?.warning, true);
  assert.equal(claude.limitBars.find((b) => b.windowId === "5h")?.warning, false);

  // Normalized accounts comparison included directly in dashboard response.
  assert.equal(weekly.accounts.available, true);
  assert.equal(weekly.accounts.accounts.length, 2);
  assert.equal(weekly.accounts.totalTokens, 800_000);
  assert.equal(weekly.accounts.unpricedRecords, 1);

  // 30-day range switches to rolling token mode (not scaled to a 7-day weekly limit) while preserving live provider limits.
  const monthly = buildUsageDashboard({
    rows,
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
    days: 30,
    timeZone: "UTC",
    now: NOW,
  });
  assert.equal(monthly.view.windowMode, "rolling");
  assert.equal(monthly.view.days.length, 30);
  assert.equal(monthly.view.hasLimit, false);
  assert.equal(monthly.view.limitPercent, null);
  assert.ok(monthly.view.totalTokens > weekly.view.totalTokens, "30-day range includes Nov 25 turns");
  assert.equal(monthly.providers.length, 1);
  assert.equal(monthly.providers[0]!.windows[0]!.usedPercent, 84);
});

test("merges newer T3 flat providerUsageLimits with server.getConfig metadata and supports route refresh=1 cache invalidation", async () => {
  let limitsCalls = 0;
  let configCalls = 0;
  let summaryCalls = 0;
  let usedFrac = 0.82;
  let credits = 2;

  const routes = createUsageDashboardRoutes({
    now: () => NOW,
    cacheTtlMs: 30_000,
    getTimeZone: async () => "UTC",
    readUsageRows: async () => ({
      since: "2026-11-12",
      until: "2026-12-11",
      timeZone: "UTC",
      ledgerSince: "2026-11-12T00:00:00Z",
      days: ["2026-12-10"],
      rows: [row({ day: "2026-12-10", bot: "scout", source: "you", model: "claude-opus-5-5", input: 100_000, output: 25_000 })],
    }),
    readProviderUsageLimits: async () => {
      limitsCalls++;
      return [
        { instanceId: "claude-work", label: "Claude", window: "weekly", used: Math.round(usedFrac * 100), limit: 100, fraction: usedFrac, resetsAt: "2026-12-15T00:00:00Z", resetCredits: credits },
        { instanceId: "disabled-codex", label: "Codex", window: "weekly", fraction: 0.99, resetsAt: "2026-12-16T00:00:00Z", resetCredits: 0 },
      ];
    },
    readProviderConfig: async () => {
      configCalls++;
      return {
        providers: [
          {
            instanceId: "claude-work",
            driver: "claudeAgent",
            displayName: "Claude (work)",
            enabled: true,
            usageLimits: {
              checkedAt: "2026-12-11T11:55:00Z",
              windows: [
                { id: "5h", label: "Session", usedPercent: 18, resetsAt: "2026-12-11T16:00:00Z" },
                { id: "weekly", label: "Weekly", usedPercent: 50, resetsAt: "2026-12-15T00:00:00Z" },
              ],
              externalUsage: { url: "https://claude.ai/settings/usage" },
            },
          },
          {
            instanceId: "disabled-codex",
            driver: "codex",
            displayName: "Codex",
            enabled: false,
          },
          {
            instanceId: "local-ollama",
            driver: "opencode",
            displayName: "Local Ollama",
            enabled: true,
            usageLimits: { unavailable: { reason: "unsupported" }, windows: [] },
          },
        ],
      };
    },
    readUsageSummary: async () => {
      summaryCalls++;
      return { buckets: [{ provider: "claudeAgent", totals: { uncachedInputTokens: 100_000, outputTokens: 25_000 }, costUsd: 1.25 }] };
    },
    send: (res, status, body, headers = {}) => {
      Object.assign(res, { status, body, headers });
    },
  });

  const r1 = makeReq("GET", "/api/usage/dashboard?lab=all&days=7");
  assert.equal(await routes.handle(r1.req, r1.res, r1.url), true);
  assert.equal(r1.res.status, 200);
  const p1 = r1.res.body as UsageDashboardResponse;
  assert.deepEqual(p1.providers.map((p) => p.id), ["claude-work", "local-ollama"]);
  const claude = p1.providers[0]!;
  assert.equal(claude.name, "Claude (work)");
  assert.equal(claude.driver, "claudeAgent");
  assert.equal(claude.externalUrl, "https://claude.ai/settings/usage");
  assert.equal(claude.checkedAt, "2026-12-11T11:55:00Z");
  assert.equal(claude.resetCredits, 2);
  // Fresh weekly percent (82%) wins over stale config weekly (50%), while Session (18%) from config is retained.
  assert.equal(claude.windows.find((w) => w.kind === "weekly")?.usedPercent, 82);
  assert.equal(claude.windows.find((w) => w.kind === "session")?.usedPercent, 18);
  assert.equal(p1.providers[1]!.unavailable, true);
  assert.equal(p1.providers[1]!.unavailableReason, "unsupported");
  assert.equal(p1.accounts.available, true);

  // Subsequent normal read hits cache (no extra RPC calls).
  const r2 = makeReq("GET", "/api/usage/dashboard?lab=all&days=7");
  await routes.handle(r2.req, r2.res, r2.url);
  assert.deepEqual([limitsCalls, configCalls, summaryCalls], [1, 1, 1]);

  // After a reset credit, `?refresh=1` bypasses and clears caches immediately.
  usedFrac = 0;
  credits = 1;
  const r3 = makeReq("GET", "/api/usage/dashboard?lab=all&days=7&refresh=1");
  await routes.handle(r3.req, r3.res, r3.url);
  assert.deepEqual([limitsCalls, configCalls, summaryCalls], [2, 2, 2]);
  const p3 = r3.res.body as UsageDashboardResponse;
  assert.equal(p3.providers[0]!.windows.find((w) => w.kind === "weekly")?.usedPercent, 0);
  assert.equal(p3.providers[0]!.resetCredits, 1);
});

test("a usage summary refused for a missing permission is logged once and not asked again until it expires, a refresh, or a new token", async () => {
  let clock = NOW;
  let summaryCalls = 0;
  let allow = false;
  const logs: string[] = [];
  // The shape T3Client.call rejects with: describeCause's JSON as the message, the encoded Cause as `cause`.
  const refusal = () => {
    const error = { _tag: "EnvironmentAuthorizationError", message: "The authenticated token is missing required scope: diagnostics:read.", requiredScope: "orchestration:read", requiredPermission: "diagnostics:read" };
    return Object.assign(new Error(JSON.stringify(error)), { cause: [{ _tag: "Fail", error }] });
  };
  const routes = createUsageDashboardRoutes({
    now: () => clock,
    cacheTtlMs: 30_000,
    log: (line) => logs.push(line),
    getTimeZone: async () => "UTC",
    readUsageRows: async () => ({ since: "2026-12-05", until: "2026-12-11", timeZone: "UTC", ledgerSince: "2026-12-01T00:00:00Z", days: ["2026-12-10"], rows: [row({ input: 1000 })] }),
    readUsageSummary: async () => {
      summaryCalls++;
      if (!allow) throw refusal();
      return { buckets: [{ provider: "claude", totals: { uncachedInputTokens: 10, outputTokens: 1 }, costUsd: 1 }] };
    },
    send: (res, status, body, headers = {}) => { Object.assign(res, { status, body, headers }); },
  });
  const get = async (query = "") => {
    const r = makeReq("GET", `/api/usage/dashboard?days=7${query}`);
    await routes.handle(r.req, r.res, r.url);
    assert.equal(r.res.status, 200, "a refusal degrades, never fails the dashboard");
    return r.res.body as UsageDashboardResponse;
  };
  assert.equal((await get()).accounts.available, false);
  for (let i = 0; i < 20; i++) { clock += 15_000; await get(); }
  assert.equal(summaryCalls, 1, "no T3 call per poll while the refusal stands");
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /lacks the diagnostics:read permission/);
  // A user's refresh asks once; still refused, it doesn't log again.
  await get("&refresh=1");
  assert.equal(summaryCalls, 2);
  assert.equal(logs.length, 1);
  // After the window it asks again, and a granted permission is used.
  allow = true;
  clock += USAGE_SUMMARY_DENIED_TTL_MS + 1;
  assert.equal((await get()).accounts.available, true);
  assert.equal(summaryCalls, 3);
  // A new token clears a remembered refusal at once.
  allow = false;
  await get("&refresh=1");
  assert.equal(summaryCalls, 4);
  routes.clearCache();
  allow = true;
  assert.equal((await get()).accounts.available, true);
  assert.equal(summaryCalls, 5);
});
