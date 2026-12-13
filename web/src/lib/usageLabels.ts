import { formatDate } from "../../../shared/i18n/format.mts";
import type { Formatters, TranslateFn } from "../../../shared/i18n/types.mts";
import type { CountdownPart, UsageLevel } from "../../../shared/usage.mts";

/** Ledger days are UTC dates. Provider reset timestamps use the dashboard's time zone. */
export function usageDay(value: string, locale: string, timeZone = "UTC"): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return "";
  try {
    return formatDate(ms, locale, { month: "short", day: "numeric", timeZone });
  } catch {
    return formatDate(ms, locale, { month: "short", day: "numeric", timeZone: "UTC" });
  }
}

export function levelLabel(level: UsageLevel, t: TranslateFn): string | null {
  if (level === "exhausted") return t("settings.usage.limitReached");
  if (level === "warning") return t("settings.usage.almostUsed");
  return null;
}

/** Phone rows use compact units. The dashboard and its tooltip use the largest whole unit. */
export function resetLabel(parts: CountdownPart[] | CountdownPart | null, formatNumber: Formatters["formatNumber"], t: TranslateFn): string {
  const compact = Array.isArray(parts);
  const units = compact ? parts : parts ? [parts] : [];
  if (!units.length) return t("settings.usage.resetsSoon");
  const time = units.map(({ value, unit }) => formatNumber(value, { style: "unit", unit, unitDisplay: compact ? "narrow" : "long" })).join(" ");
  return t("settings.usage.resetsIn", { time });
}
