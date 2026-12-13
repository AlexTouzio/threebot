import {
  parseProviderUsageLimits, totalInputTokens, usageDisplayPercent,
  type ParsedProviderLimit, type UsageDashboardResponse, type UsageLabFilter, type UsageRow,
} from "../../../shared/usage.mts";
import { apiRequest } from "./api";
import { providerRecords } from "./providerData";

export * from "../../../shared/usage.mts";

// ---------- Shared provider-peak & DetailsOverviewTab helpers ----------

export function parseProviderUsage(value: unknown): ParsedProviderLimit[] {
  return parseProviderUsageLimits({ providers: providerRecords(value) });
}

export function peakUsage(providers: readonly ParsedProviderLimit[]): number | null {
  const percents = providers.flatMap(p => p.unavailable ? [] : p.windows.map(window => window.usedPercent));
  return percents.length ? usageDisplayPercent(Math.max(...percents)) : null;
}

export type BotUsage = { since: string; until: string; timeZone: string; ledgerSince: string; days: string[]; rows: UsageRow[] };
export const readBotUsage = (days: 7 | 30) => apiRequest<BotUsage>(`/api/usage/bots?days=${days}`, { cache: "no-store" });

/** Everything charged as input, cache reads and writes included (output never is). */
export const totalIn = (row: Pick<UsageRow, "input" | "cached" | "cacheWrite">) => totalInputTokens(row);

// ---------- Consolidated Dashboard Client & Shared Cache ----------

const CLIENT_CACHE_TTL_MS = 15_000;

type DashboardCacheEntry = {
  at: number;
  data: UsageDashboardResponse;
};

const dashboardCacheByDays = new Map<number, DashboardCacheEntry>();
const dashboardInflightByKey = new Map<number, Promise<UsageDashboardResponse>>();
const invalidationListeners = new Set<() => void>();

/** Clear the client-side usage dashboard cache and optionally notify mounted usage views. */
export function clearUsageDashboardCache(notify = false): void {
  dashboardCacheByDays.clear();
  dashboardInflightByKey.clear();
  if (notify) {
    for (const listener of invalidationListeners) listener();
  }
}

/** Subscribe to cache invalidations (e.g., after a reset credit is consumed in another Settings pane). */
export function subscribeUsageDashboardInvalidation(listener: () => void): () => void {
  invalidationListeners.add(listener);
  return () => { invalidationListeners.delete(listener); };
}

function selectLabFromCached(cached: UsageDashboardResponse, lab: UsageLabFilter): UsageDashboardResponse | null {
  if (cached.activeLab === lab) return cached;
  const targetView = cached.views?.[lab];
  if (!targetView) return null;
  return { ...cached, activeLab: lab, view: targetView };
}

/**
 * Fetch the consolidated Usage Dashboard payload from `GET /api/usage/dashboard`.
 * Deduplicates concurrent requests and briefly caches responses per `days` window so switching
 * lab tabs or navigating between Settings → Usage and Settings → Models avoids redundant fetches.
 */
export function fetchUsageDashboard({
  lab = "all",
  days = 7,
  refresh = false,
}: { lab?: UsageLabFilter; days?: number; refresh?: boolean } = {}): Promise<UsageDashboardResponse> {
  const safeDays = Math.max(1, Math.min(90, Math.round(days) || 7));
  const now = Date.now();

  if (!refresh) {
    const cached = dashboardCacheByDays.get(safeDays);
    if (cached && now - cached.at < CLIENT_CACHE_TTL_MS) {
      const hit = selectLabFromCached(cached.data, lab);
      if (hit) return Promise.resolve(hit);
    }
  } else {
    dashboardCacheByDays.delete(safeDays);
  }

  const inflightKey = safeDays;
  const existing = !refresh ? dashboardInflightByKey.get(inflightKey) : undefined;
  if (existing) return existing.then(data => selectLabFromCached(data, lab) ?? data);

  const params = new URLSearchParams({ lab, days: String(safeDays) });
  if (refresh) params.set("refresh", "1");

  const task = apiRequest<UsageDashboardResponse>(`/api/usage/dashboard?${params.toString()}`, { cache: "no-store" })
    .then((res) => {
      if (dashboardInflightByKey.get(inflightKey) === task) dashboardCacheByDays.set(safeDays, { at: Date.now(), data: res });
      return res;
    })
    .finally(() => {
      if (dashboardInflightByKey.get(inflightKey) === task) {
        dashboardInflightByKey.delete(inflightKey);
      }
    });

  dashboardInflightByKey.set(inflightKey, task);
  return task;
}

function findFreshCachedDashboard(now = Date.now()): UsageDashboardResponse | null {
  let freshest: DashboardCacheEntry | null = null;
  for (const entry of dashboardCacheByDays.values()) {
    if (now - entry.at >= CLIENT_CACHE_TTL_MS) continue;
    if (!freshest || entry.at > freshest.at) freshest = entry;
  }
  return freshest?.data ?? null;
}

/** Synchronously read normalized provider limits from the shared dashboard cache when fresh, performing zero network calls. */
export function peekCachedProviderLimits(now = Date.now()): ParsedProviderLimit[] | null {
  const cached = findFreshCachedDashboard(now);
  return cached ? (cached.providers ?? []) : null;
}

/**
 * Load normalized provider limits for compact surfaces (such as Settings → Models and model pickers)
 * from the single server dashboard endpoint without duplicate `/api/t3/usage-limits` fetches or client parsing.
 */
export async function loadNormalizedProviderLimits({
  refresh = false,
}: { refresh?: boolean } = {}): Promise<{ supported: boolean; providers: ParsedProviderLimit[] }> {
  if (!refresh) {
    const cached = findFreshCachedDashboard();
    if (cached) {
      return {
        supported: true,
        providers: cached.providers ?? [],
      };
    }
    const inflight = dashboardInflightByKey.values().next().value;
    if (inflight) {
      const dashboard = await inflight;
      return {
        supported: true,
        providers: dashboard.providers ?? [],
      };
    }
  }
  const dashboard = await fetchUsageDashboard({ lab: "all", days: 7, refresh });
  return {
    supported: true,
    providers: dashboard.providers ?? [],
  };
}

export type ResetCreditResult = {
  consumed: boolean;
  unsupported?: boolean;
  message: string;
};

/**
 * Consume a provider reset credit via T3 Code (`POST /api/t3/usage-limits/:id/reset-credit`),
 * invalidating cached usage snapshots so all Settings panes reflect the reset immediately.
 */
export async function consumeProviderResetCredit(instanceId: string): Promise<ResetCreditResult> {
  const res = await fetch(`/api/t3/usage-limits/${encodeURIComponent(instanceId)}/reset-credit`, {
    method: "POST",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const body: unknown = await res.json().catch(() => ({}));
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if (!res.ok) {
    const errorMessage = typeof record.error === "string" ? record.error : `HTTP ${res.status}`;
    if (res.status === 501 || record.unsupported === true) {
      return {
        consumed: false,
        unsupported: true,
        message: errorMessage,
      };
    }
    throw new Error(errorMessage);
  }
  const consumed = record.consumed === true;
  clearUsageDashboardCache(true);
  return {
    consumed,
    message: consumed ? "Limit reset." : "T3 Code didn't use the credit.",
  };
}
