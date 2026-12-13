// Account status, availability, sign-in and truthful quota UI shared by both model pickers.
import clsx from "clsx";
import { RefreshCw } from "lucide-react";
import type { HTMLAttributes } from "react";
import type { TranslateFn } from "../i18n";
import { FEATURED_ACCOUNTS, OTHER_ACCOUNTS } from "../lib/firstRun";
import {
  type AccountQuotaSummary,
  type AccountQuotaWindowSummary,
  type ProviderAccountMeta,
  type ProviderAvailability,
} from "../lib/modelPicker";
import type { Provider } from "../lib/types";
import { formatCountdown } from "../lib/usageApi";
import { ProviderConnect } from "./AddProviderButton";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { Modal, Pill, Spinner } from "./ui";

export function availabilityLabel(
  availability: ProviderAvailability,
  t: TranslateFn,
  short = false,
): string {
  if (availability === "ready") return t("modelPicker.statusReady");
  if (availability === "sign-in") return short ? t("modelPicker.statusSignInShort") : t("modelPicker.statusSignIn");
  if (availability === "disabled") return t("modelPicker.statusDisabled");
  return t("modelPicker.statusUnavailable");
}

export function AvailabilityPill({ availability, t, short, ...rest }: {
  availability: ProviderAvailability;
  t: TranslateFn;
  short?: boolean;
} & HTMLAttributes<HTMLSpanElement>) {
  return <span className={clsx("model-availability-pill", `is-${availability}`)} {...rest}>{availabilityLabel(availability, t, short)}</span>;
}

export const quotaTone = (window: Pick<AccountQuotaWindowSummary, "exhausted" | "warning"> | undefined) =>
  window?.exhausted ? "is-exhausted" : window?.warning ? "is-warn" : "";

export function formatQuotaWindowText(window: AccountQuotaWindowSummary, t: TranslateFn): string {
  if (window.resetMs === null) {
    return t("modelPicker.quotaLeft", { percent: window.remainingPercent });
  }
  if (window.resetMs <= 0) {
    return t("modelPicker.quotaLeftResetsSoon", { percent: window.remainingPercent });
  }
  return t("modelPicker.quotaLeftResetsIn", {
    percent: window.remainingPercent,
    time: formatCountdown(window.resetMs),
  });
}

export function formatResetCountdown(window: AccountQuotaWindowSummary, t: TranslateFn): string | null {
  if (window.resetMs === null) return null;
  if (window.resetMs <= 0) return t("modelPicker.resetsSoon");
  return t("modelPicker.resetsIn", { time: formatCountdown(window.resetMs) });
}

export function providerTabAriaLabel(
  meta: ProviderAccountMeta,
  quota: AccountQuotaSummary | undefined,
  t: TranslateFn,
): string {
  const parts = [meta.tabLabel];
  if (meta.identityDetail) parts.push(meta.identityDetail);
  if (meta.availability !== "ready") {
    parts.push(availabilityLabel(meta.availability, t));
  } else if (quota) {
    parts.push(formatQuotaWindowText(quota.primary, t));
  }
  return parts.join(", ");
}

export function shouldShowAccountBanner(
  provider: Provider | undefined,
  meta: ProviderAccountMeta | undefined,
  quota: AccountQuotaSummary | undefined,
): boolean {
  if (!provider || !meta) return false;
  return (
    meta.hasSiblingAccounts
    || meta.identityDetail !== null
    || meta.availability !== "ready"
    || Boolean(quota)
  );
}

function nonReadyMessage(
  provider: Provider,
  availability: ProviderAvailability,
  isRemote: boolean,
  hasCustomSignIn: boolean,
  t: TranslateFn,
): string {
  const custom = provider.message?.trim();
  if (custom) return custom;
  if (availability === "sign-in") {
    return isRemote && !hasCustomSignIn ? t("modelPicker.signInRemoteHint") : t("modelPicker.signInNeededHint");
  }
  if (availability === "disabled") return t("modelPicker.disabledHint");
  return t("modelPicker.unavailableHint");
}

/** Compact account identity, availability, sign-in action, and real quota remaining/reset banner. */
export function ProviderAccountBanner({
  provider,
  meta,
  quota,
  isRemote,
  compact = false,
  className,
  refreshing = false,
  onSignIn,
  onRefresh,
  t,
}: {
  provider: Provider;
  meta: ProviderAccountMeta;
  quota: AccountQuotaSummary | undefined;
  isRemote: boolean;
  compact?: boolean;
  className?: string;
  refreshing?: boolean;
  onSignIn?: (provider: Provider) => void;
  onRefresh?: () => void;
  t: TranslateFn;
}) {
  const isReady = meta.availability === "ready";
  const canSignIn = meta.availability === "sign-in" && (!isRemote || Boolean(onSignIn));
  const windowsToShow = isReady && quota ? (compact ? quota.windows.slice(0, 2) : quota.windows) : [];

  return (
    <div
      className={clsx("model-account-banner shrink-0 space-y-2", compact && "is-compact", className)}
      data-account-banner={provider.instanceId}
      data-availability={meta.availability}
    >
      <div className="flex items-start gap-2">
        <ProviderInstanceIcon
          driver={provider.driver}
          displayName={meta.displayName}
          className={clsx("mt-0.5 shrink-0 text-muted", compact ? "size-4" : "size-[18px]")}
          iconClassName={compact ? "size-4" : "size-[18px]"}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
            <span className={clsx("truncate font-medium text-fg", compact ? "text-[12.5px]" : "text-[13px]")}>
              {meta.tabLabel}
            </span>
            {!isReady && <AvailabilityPill availability={meta.availability} t={t} data-account-status={meta.availability} />}
          </div>
          {meta.identityDetail && (
            <p className="mt-0.5 truncate text-[11.5px] text-muted" title={meta.identityDetail}>
              {meta.identityDetail}
            </p>
          )}
        </div>
      </div>

      {windowsToShow.length > 0 && (
        <div className={clsx("space-y-1.5", compact && "space-y-1")} data-account-quota={provider.instanceId}>
          {windowsToShow.map((win) => {
            const tone = quotaTone(win);
            const resetText = formatResetCountdown(win, t);
            return (
              <div key={win.id} data-quota-window={`${provider.instanceId}:${win.id}`} className="space-y-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[11.5px]">
                  <span className="truncate text-muted">{win.label}</span>
                  <span className={clsx("model-quota-text shrink-0", tone)}>
                    {t("modelPicker.quotaLeft", { percent: win.remainingPercent })}
                    {resetText && ` · ${resetText}`}
                  </span>
                </div>
                <div
                  className={clsx("model-quota-meter", tone)}
                  role="meter"
                  aria-label={t("modelPicker.quotaMeterAria", {
                    account: meta.tabLabel,
                    window: win.label,
                    percent: win.remainingPercent,
                  })}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={win.remainingPercent}
                  data-usage-warning={win.warning ? "true" : "false"}
                >
                  <i style={{ width: `${Math.min(100, Math.max(win.remainingPercent > 0 ? 3 : 0, win.remainingPercent))}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {!isReady && (
        <div className="space-y-2">
          <p className="text-[12px] leading-snug text-muted break-words">
            {nonReadyMessage(provider, meta.availability, isRemote, Boolean(onSignIn), t)}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {canSignIn && (
              <Pill
                variant="primary"
                className="model-account-action h-8 px-3 text-[12.5px]"
                data-provider-signin={provider.instanceId}
                aria-label={t("modelPicker.signInAria", { account: meta.tabLabel })}
                onClick={() => onSignIn?.(provider)}
              >
                {t("modelPicker.signInAction")}
              </Pill>
            )}
            {meta.availability === "unavailable" && onRefresh && (
              <Pill
                variant="soft"
                className="model-account-action h-8 px-3 text-[12.5px]"
                disabled={refreshing}
                data-provider-refresh={provider.instanceId}
                onClick={onRefresh}
              >
                {refreshing ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
                {refreshing ? t("common.checking") : t("common.checkAgain")}
              </Pill>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** In-place per-account sign-in sheet using the existing `ProviderConnect` flow scoped to `provider.instanceId`. */
export function ProviderSignInModal({
  provider,
  accountLabel,
  onConnected,
  onClose,
  t,
}: {
  provider: Provider;
  accountLabel: string;
  onConnected: () => void;
  onClose: () => void;
  t: TranslateFn;
}) {
  const known = [...FEATURED_ACCOUNTS, ...OTHER_ACCOUNTS].find((entry) => entry.id === provider.driver);
  const accountProvider = {
    id: provider.driver,
    name: accountLabel,
    blurb: provider.message?.trim() || known?.blurb || "",
  };
  return (
    <Modal
      onClose={onClose}
      title={t("modelPicker.signInAria", { account: accountLabel })}
      className="w-[460px] max-w-full"
    >
      <div className="dialog-body px-5 pb-5">
        <ProviderConnect
          provider={accountProvider}
          instanceId={provider.instanceId}
          alreadyConnected={false}
          matchedProviders={[]}
          onConnected={onConnected}
        />
      </div>
    </Modal>
  );
}
