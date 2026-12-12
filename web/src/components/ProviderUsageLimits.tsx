// Settings → Models reads the same cached dashboard as Usage, which supplies its providers directly.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { currentT3Features, noteFeature } from "../lib/t3Extensions";
import {
  consumeProviderResetCredit,
  formatCountdown,
  groupProviderLimits,
  inferDriverForLab,
  isUsageWarning,
  loadNormalizedProviderLimits,
  resetsIn,
  subscribeUsageDashboardInvalidation,
  type ParsedProviderLimit,
  type ResetCreditResult,
  type UsageLabFilter,
} from "../lib/usageApi";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { Pill } from "./ui";

export { formatCountdown };

export type ProviderUsageLimitsProps = {
  /** Pre-normalized providers from `UsageDashboardResponse`. When supplied, performs zero network fetches. */
  providers?: readonly ParsedProviderLimit[];
  /** Optional AI lab filter (defaults to `"all"`). */
  lab?: UsageLabFilter;
  /** Compact inline view for Settings → Models (`true`), or grouped cards + notes for Settings → Usage (`false`). */
  compact?: boolean;
  /** Optional custom reset-credit handler (e.g. parent `UsagePanel` refreshing the full dashboard). */
  onResetCredit?: (instanceId: string) => Promise<ResetCreditResult | void>;
  /** Standalone refresh interval in ms (defaults to `60_000`; `0` disables polling). */
  refreshMs?: number;
  /** Clock override for deterministic countdowns and tests. */
  now?: () => number;
  /** Optional custom loader for standalone mode (primarily for tests). */
  loadProviders?: (options?: { refresh?: boolean }) => Promise<{ supported: boolean; providers: ParsedProviderLimit[] }>;
};

export function ProviderUsageLimits({
  providers: suppliedProviders,
  lab = "all",
  compact = true,
  onResetCredit,
  refreshMs = 60_000,
  now = () => Date.now(),
  loadProviders = loadNormalizedProviderLimits,
}: ProviderUsageLimitsProps = {}) {
  const [loadedProviders, setLoadedProviders] = useState<ParsedProviderLimit[] | null>(null);
  const [, setTick] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const resettingOwnRef = useRef(false);
  const [creditUnsupported, setCreditUnsupported] = useState(
    () => currentT3Features().consumeResetCredit === "unsupported",
  );
  const resetCreditUnsupported = creditUnsupported || currentT3Features().consumeResetCredit === "unsupported";

  const providers = suppliedProviders !== undefined ? suppliedProviders : loadedProviders;

  // Standalone fetch mode (Settings → Models): reads the shared normalized dashboard cache once and polls gently.
  useEffect(() => {
    if (suppliedProviders !== undefined) return;
    let live = true;
    let reloadTimer: ReturnType<typeof setInterval> | null = null;
    const stopReload = () => {
      if (reloadTimer) {
        clearInterval(reloadTimer);
        reloadTimer = null;
      }
    };
    const load = (refresh = false) =>
      loadProviders({ refresh }).then(
        (answer) => {
          if (!live) return;
          if (!answer.supported) {
            setLoadedProviders(null);
            stopReload();
            return;
          }
          setLoadedProviders(answer.providers);
        },
        () => {},
      );

    void load(false);
    if (refreshMs > 0) {
      reloadTimer = setInterval(() => void load(false), refreshMs);
    }
    const unsub = subscribeUsageDashboardInvalidation(() => {
      if (resettingOwnRef.current) return;
      void load(true);
    });
    return () => {
      live = false;
      stopReload();
      unsub();
    };
  }, [suppliedProviders, refreshMs, loadProviders]);

  const visibleProviders = useMemo(() => {
    if (!providers) return [];
    if (lab === "all") return [...providers];
    return providers.filter((p) => p.lab === lab);
  }, [providers, lab]);

  const hasAnyResetTimer = useMemo(
    () => visibleProviders.some((p) => !p.unavailable && p.windows.some((w) => w.resetsAt !== null)),
    [visibleProviders],
  );

  // Tick countdown labels every 30s only while at least one window has a reset timestamp.
  useEffect(() => {
    if (!hasAnyResetTimer) return;
    const timer = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, [hasAnyResetTimer]);

  const handleReset = async (instanceId: string) => {
    setBusy(instanceId);
    setMessage(null);
    resettingOwnRef.current = true;
    try {
      const result = onResetCredit
        ? await onResetCredit(instanceId)
        : await consumeProviderResetCredit(instanceId);
      if (result && typeof result === "object") {
        if ("unsupported" in result && result.unsupported) {
          noteFeature("consumeResetCredit", "unsupported");
          setCreditUnsupported(true);
        }
        if ("message" in result && typeof result.message === "string") {
          setMessage(result.message);
        } else {
          setMessage("Limit reset.");
        }
      } else {
        setMessage("Limit reset.");
      }
      if (suppliedProviders === undefined && !(result && typeof result === "object" && "unsupported" in result && result.unsupported)) {
        const refreshed = await loadProviders({ refresh: true });
        if (refreshed.supported) setLoadedProviders(refreshed.providers);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Couldn't use the credit.");
    } finally {
      resettingOwnRef.current = false;
      setBusy(null);
    }
  };

  const activeProviders = useMemo(
    () => visibleProviders.filter((p) => !p.unavailable && p.windows.length > 0),
    [visibleProviders],
  );

  const currentNow = now();

  // ---------- Compact mode (Settings → Models) ----------
  if (compact) {
    if (!activeProviders.length) return null;
    return (
      <section aria-label="Usage limits" data-provider-limits="compact" className="space-y-3">
        {activeProviders.map((provider) => {
          const driver = provider.driver || inferDriverForLab(provider.lab);
          const hasCredit = provider.resetCredits !== null && provider.resetCredits > 0;
          return (
            <div key={provider.id} data-limit={provider.id} className="space-y-2">
              {provider.windows.map((win) => {
                const pct = Math.round(win.usedPercent);
                const warn = isUsageWarning(win.usedPercent);
                const resetMs = win.resetsAt ? Date.parse(win.resetsAt) - currentNow : null;
                return (
                  <div key={`${provider.id}-${win.id}`} data-limit-window={`${provider.id}:${win.id}`}>
                    <div className="flex items-baseline justify-between gap-2 text-[13px]">
                      <span className="flex min-w-0 items-center gap-1.5 font-medium">
                        <ProviderInstanceIcon driver={driver} displayName={provider.name} iconClassName="size-3.5" />
                        <span className="truncate">{provider.name}</span>
                        <span className="shrink-0 font-normal text-muted">· {win.label}</span>
                      </span>
                      <span className="shrink-0 text-muted tabular-nums">
                        {pct}% used
                        {warn && (
                          <span
                            data-usage-warning="true"
                            className="ml-1.5 font-medium"
                            style={{ color: "var(--usage-warn)" }}
                          >
                            · Almost used
                          </span>
                        )}
                        {resetMs !== null && ` · resets in ${formatCountdown(resetMs)}`}
                      </span>
                    </div>
                    <div
                      className="mt-1 h-2 overflow-hidden rounded-full bg-pill-soft"
                      role="meter"
                      aria-label={`${provider.name} ${win.label}`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={pct}
                      data-usage-warning={warn ? "true" : "false"}
                    >
                      <div
                        className="h-full rounded-full transition-all duration-200"
                        style={{
                          width: `${Math.min(100, Math.max(pct > 0 ? 2 : 0, pct))}%`,
                          backgroundColor: warn ? "var(--usage-warn)" : "var(--accent)",
                        }}
                      />
                    </div>
                  </div>
                );
              })}

              {(hasCredit || provider.externalUrl) && (
                <div className="flex flex-wrap items-center gap-2.5 pt-0.5 text-[12.5px] text-muted">
                  {hasCredit && (
                    resetCreditUnsupported ? (
                      <span>
                        {provider.resetCredits} reset credit{provider.resetCredits === 1 ? "" : "s"} available
                      </span>
                    ) : (
                      <Pill
                        variant="soft"
                        data-reset-credit={provider.id}
                        disabled={busy !== null}
                        onClick={() => void handleReset(provider.id)}
                      >
                        {busy === provider.id
                          ? "Resetting…"
                          : `Use a reset credit (${provider.resetCredits} left)`}
                      </Pill>
                    )
                  )}
                  {provider.externalUrl && (
                    <a
                      href={provider.externalUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-fg underline underline-offset-2"
                    >
                      Manage usage ↗
                    </a>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {message && <p className="text-[12.5px] text-muted" role="status">{message}</p>}
      </section>
    );
  }

  // ---------- Full grouped mode (Settings → Usage) ----------
  const cards = groupProviderLimits(visibleProviders);
  const notes = visibleProviders.filter(
    (p) => p.unavailable || !p.windows.length || (p.resetCredits !== null && p.resetCredits > 0) || p.externalUrl,
  );
  const checkedAt = visibleProviders
    .map((p) => p.checkedAt)
    .filter((at): at is string => Boolean(at && Number.isFinite(Date.parse(at))))
    .sort()[0] ?? null;

  return (
    <div data-provider-limits="full">
      {cards.length > 0 ? (
        <div className="usage-cards">
          {cards.map((card) => (
            <section className="usage-card" key={card.title} data-limit-card={card.title}>
              <h3>{card.title}</h3>
              {card.rows.map((row, index) => {
                const pct = Math.round(row.usedPercent);
                const warn = row.warning;
                return (
                  <div
                    className="usage-prov"
                    key={`${row.providerId}:${row.windowId}:${index}`}
                    data-limit-row={`${row.providerId}:${row.windowId}`}
                  >
                    <div className="usage-tile" aria-hidden="true">
                      <ProviderInstanceIcon driver={row.driver} displayName={row.provider} iconClassName="size-4" />
                    </div>
                    <div className="usage-who">
                      <div className="usage-name flex items-center gap-1.5" title={row.provider}>
                        <span className="truncate">{row.provider}</span>
                        {warn && (
                          <span
                            data-usage-warning="true"
                            className="shrink-0 text-[11.5px] font-medium"
                            style={{ color: "var(--usage-warn)" }}
                          >
                            Almost used
                          </span>
                        )}
                      </div>
                      {row.resetsAt && (
                        <div className="usage-reset" title={new Date(row.resetsAt).toLocaleString()}>
                          {resetsIn(row.resetsAt, currentNow)}
                        </div>
                      )}
                    </div>
                    <div
                      className={clsx("usage-bar", warn && "usage-bar-warn")}
                      role="meter"
                      aria-label={`${row.provider} ${card.title}`}
                      aria-valuenow={pct}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      data-usage-warning={warn ? "true" : "false"}
                    >
                      <i style={{ width: `${Math.min(100, Math.max(pct > 0 ? 1 : 0, pct))}%` }} />
                    </div>
                    <div className="usage-pct">{pct}%</div>
                  </div>
                );
              })}
            </section>
          ))}
        </div>
      ) : (
        visibleProviders.length === 0 && <p className="usage-empty">No provider limits reported.</p>
      )}

      {(notes.length > 0 || checkedAt || message) && (
        <div className="usage-notes" data-usage-notes="true">
          {notes.map((provider) => {
            const hasCredit = provider.resetCredits !== null && provider.resetCredits > 0;
            return (
              <div
                key={provider.id}
                data-provider-note={provider.id}
                className="my-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5"
              >
                <span className="font-medium text-fg">{provider.name}</span>
                {(!provider.windows.length || provider.unavailable) && (
                  <span>
                    {provider.unavailable ? "doesn't report usage limits" : "no usage windows reported"}
                  </span>
                )}
                {hasCredit && (
                  resetCreditUnsupported ? (
                    <span>
                      {provider.resetCredits} reset credit{provider.resetCredits === 1 ? "" : "s"} available
                    </span>
                  ) : (
                    <Pill
                      variant="soft"
                      data-reset-credit={provider.id}
                      disabled={busy !== null}
                      onClick={() => void handleReset(provider.id)}
                    >
                      {busy === provider.id
                        ? "Resetting…"
                        : `Use a reset credit (${provider.resetCredits} left)`}
                    </Pill>
                  )
                )}
                {provider.externalUrl && (
                  <a href={provider.externalUrl} target="_blank" rel="noreferrer">
                    Manage usage ↗
                  </a>
                )}
              </div>
            );
          })}
          {checkedAt && <p>Updated {new Date(checkedAt).toLocaleString()}</p>}
          {message && <p role="status" className="text-fg">{message}</p>}
        </div>
      )}
    </div>
  );
}
