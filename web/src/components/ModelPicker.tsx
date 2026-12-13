// Threebot's own model selector. It lists T3's providers and models and writes a T3 model selection,
// so a choice here is the same choice in T3 Code.
import clsx from "clsx";
import { Check, ChevronRight, RefreshCw, Star } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type Ref } from "react";
import { useT } from "../i18n";
import {
  ambiguousModelKeys,
  applyModelPreferences,
  buildProviderAccountMeta,
  findAmbiguousModels,
  isAmbiguousModel,
  isProviderReady,
  needsAccountDisambiguation,
  rankModelPickerSearch,
  type ProviderAccountMeta,
} from "../lib/modelPicker";
import {
  buildProviderOptionSelectionsFromDescriptors,
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  getDisplayModelName,
  getSelectedTraits,
  getTriggerDisplayModelName,
  replaceDescriptorCurrentValue,
  selectionForModel,
} from "../lib/modelTraits";
import type { ModelSelection, Provider, ProviderModel, ProviderModelPreferences } from "../lib/types";
import { useModelPickerData, useScopedModelLabelData } from "../lib/useModelPickerData";
import { AddProviderButton } from "./AddProviderButton";
import {
  AvailabilityPill,
  formatQuotaWindowText,
  ProviderAccountBanner,
  ProviderSignInModal,
  providerTabAriaLabel,
  quotaTone,
  shouldShowAccountBanner,
} from "./ModelPickerAccount";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { Modal, Pill, Spinner, Switch } from "./ui";
import "./ModelPicker.css";

const FAVORITES_KEY = "threebot:favorite-models";

function readFavoriteKeys(): Set<string> {
  try {
    const raw = localStorage.getItem(FAVORITES_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

function writeFavoriteKeys(keys: Set<string>) {
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(Array.from(keys)));
  } catch {}
}

/** The name the picker shows for a selection, disambiguated by account when needed, or its slug when unlisted. */
export function modelDisplayName(value: ModelSelection | null | undefined, providers: Provider[]): string {
  const provider = providers.find((p) => p.instanceId === value?.instanceId);
  const model = provider?.models.find((m) => m.slug === value?.model);
  const base = model ? getTriggerDisplayModelName(model, provider?.driver) : value?.model ?? "";
  if (!base || !provider) return base;
  const meta = buildProviderAccountMeta(providers).get(provider.instanceId);
  const ambiguous = findAmbiguousModels(providers);
  if (meta && needsAccountDisambiguation(meta, model, ambiguous)) {
    return `${base} (${meta.badgeLabel})`;
  }
  return base;
}

export function ModelLabel({
  value,
  fallback,
  wrap = false,
  providers: providersOverride,
  threadId,
  environmentId,
}: {
  value: ModelSelection | null;
  fallback?: string;
  wrap?: boolean;
  providers?: readonly Provider[];
  threadId?: string | null;
  environmentId?: string | null;
}) {
  const t = useT();
  const scoped = useScopedModelLabelData({ threadId, environmentId, providersOverride });
  const provider = scoped.providers.find((p) => p.instanceId === value?.instanceId);
  const model = provider?.models.find((m) => m.slug === value?.model);
  const meta = provider ? scoped.accountMeta.get(provider.instanceId) : undefined;
  const showAccountBadge = Boolean(provider && meta && needsAccountDisambiguation(meta, model, scoped.ambiguousModels));
  const availability = meta?.availability ?? "ready";
  const traits = provider && model
    ? buildTraitsTriggerDisplay({ driver: provider.driver, descriptors: getSelectedTraits(model, value?.options).descriptors }).label
    : "";
  const resolvedFallback = fallback ?? t("modelPicker.chooseModel");

  return <>
    {provider && <ProviderInstanceIcon driver={provider.driver} displayName={provider.displayName} className="size-4 shrink-0 text-muted" iconClassName="size-4" />}
    <span className={wrap ? "min-w-0 break-words" : "name"}>{model ? getTriggerDisplayModelName(model, provider?.driver) : value?.model || resolvedFallback}</span>
    {showAccountBadge && meta && (
      <span className="model-account-tag" data-account-badge={provider!.instanceId} title={meta.tabLabel}>
        {meta.badgeLabel}
      </span>
    )}
    {provider && availability !== "ready" && <AvailabilityPill availability={availability} t={t} short data-availability={availability} />}
    {traits && <span className={wrap ? "shrink-0 text-muted" : "traits"}>{traits}</span>}
  </>;
}

/**
 * A second step inside the same sheet: the pick waits for the caller's work to succeed, so the
 * consequence is explained where the pick was made and a failure is retried without losing it.
 */
export type ModelConfirmStep = {
  title: string;
  describe: (selection: ModelSelection) => ReactNode;
  actionLabel: string;
  busyLabel?: string;
  /** Why the action can't run right now (it stays disabled, the pick is kept). */
  unavailable?: string;
  onConfirm: (selection: ModelSelection) => Promise<void>;
};

export function ModelPicker({
  value,
  onChange,
  onClose,
  trigger,
  triggerRef,
  triggerClassName,
  describedBy,
  title,
  note,
  confirmStep,
  threadId,
  environmentId,
  onSignInProvider,
}: {
  value: ModelSelection | null;
  onChange: (selection: ModelSelection) => void;
  /** Runs when the sheet closes (favorites may have changed). */
  onClose?: () => void;
  /** Replaces the default trigger. Call `open` to show the sheet. */
  trigger?: (open: () => void) => ReactNode;
  triggerRef?: Ref<HTMLButtonElement>;
  triggerClassName?: string;
  describedBy?: string;
  title?: string;
  note?: string;
  /** Replaces the list with a confirmation step after a pick; `onChange` is not called. */
  confirmStep?: ModelConfirmStep;
  /** Optional scoped thread key for local/remote machine resolution. */
  threadId?: string | null;
  /** Optional explicit machine environmentId (`"local"` or remote id). */
  environmentId?: string | null;
  /** Optional sign-in adapter hook for accounts needing authentication. */
  onSignInProvider?: (provider: Provider) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const openSheet = () => setOpen(true);
  const sheetTitle = title ?? t("modelPicker.title");
  return <>
    {trigger ? trigger(openSheet) : (
      <button ref={triggerRef} type="button" className={clsx("model-trigger", triggerClassName)} aria-haspopup="dialog" aria-describedby={describedBy} onClick={openSheet}>
        <ModelLabel value={value} threadId={threadId} environmentId={environmentId} />
        <ChevronRight size={15} className="go" />
      </button>
    )}
    {open && (
      <ModelSheet
        value={value}
        onChange={onChange}
        onClose={() => { setOpen(false); onClose?.(); }}
        title={sheetTitle}
        note={note}
        confirmStep={confirmStep}
        threadId={threadId}
        environmentId={environmentId}
        onSignInProvider={onSignInProvider}
      />
    )}
  </>;
}

export type ListedItem = { model: ProviderModel; provider: Provider; meta: ProviderAccountMeta };

const favoriteKey = (instanceId: string, slug: string) => `${instanceId}:${slug}`;
export const isPicked = (value: ModelSelection | null, item: ListedItem) =>
  item.provider.instanceId === value?.instanceId && item.model.slug === value?.model;

/** The models a provider tab (or Favorites, or cross-account search) lists, ranked by the search when there is one. */
export function listModelItems(
  providers: Provider[],
  preferences: ProviderModelPreferences,
  activeTab: string,
  query: string,
  favorites: Set<string>,
): ListedItem[] {
  const metaById = buildProviderAccountMeta(providers);
  const listed = (provider: Provider) => applyModelPreferences(provider.models, preferences[provider.instanceId])
    .map((model): ListedItem => ({ model, provider, meta: metaById.get(provider.instanceId)! }));
  if (activeTab !== "favorites" && !query.trim()) {
    const provider = providers.find((p) => p.instanceId === activeTab) ?? providers[0];
    return provider ? listed(provider) : [];
  }
  const isFavorite = (it: ListedItem) => favorites.has(favoriteKey(it.provider.instanceId, it.model.slug));
  const all = providers.flatMap(listed);
  return rankModelPickerSearch(activeTab === "favorites" ? all.filter(isFavorite) : all, query, (it) => ({
    driver: it.provider.driver,
    providerDisplayName: it.provider.displayName,
    name: it.model.name,
    shortName: it.model.shortName,
    subProvider: it.model.subProvider,
    accountLabel: it.meta.tabLabel,
    accountEmail: it.provider.auth?.email,
    instanceId: it.provider.instanceId,
    isFavorite: isFavorite(it),
  }));
}

/** What both pickers share: scoped data, the open tab, search, favorites and in-place sign-in. */
export function usePickerState({ value, threadId, environmentId, onSignInProvider }: {
  value: ModelSelection | null;
  threadId?: string | null;
  environmentId?: string | null;
  onSignInProvider?: (provider: Provider) => void;
}) {
  const t = useT();
  const data = useModelPickerData({ threadId, environmentId, selectedInstanceId: value?.instanceId });
  const { providers, allScopedProviders, preferences, accountMeta, quotasByInstanceId, ambiguousModels, isRemote, refresh } = data;
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [favorites, setFavorites] = useState(readFavoriteKeys);
  const [signInTarget, setSignInTarget] = useState<Provider | null>(null);

  const listsTab = (id: string | null | undefined) => providers.some((p) => p.instanceId === id);
  const tab = activeTab && (activeTab === "favorites" || listsTab(activeTab))
    ? activeTab
    : value && listsTab(value.instanceId) ? value.instanceId : providers[0]?.instanceId ?? "favorites";
  const searching = query.trim().length > 0;
  const crossAccount = tab === "favorites" || searching;
  const items = useMemo(() => listModelItems(providers, preferences, tab, query, favorites), [providers, preferences, tab, query, favorites]);
  const listAmbiguity = useMemo(
    () => ambiguousModelKeys(items.map((it) => [favoriteKey(it.provider.instanceId, it.model.slug), it.model] as const)),
    [items],
  );

  const activeProvider = tab === "favorites" ? undefined : providers.find((p) => p.instanceId === tab);
  const activeMeta = activeProvider && accountMeta.get(activeProvider.instanceId);
  const activeQuota = activeProvider && quotasByInstanceId.get(activeProvider.instanceId);
  const currentProvider = allScopedProviders.find((p) => p.instanceId === value?.instanceId);
  const currentModel = currentProvider?.models.find((m) => m.slug === value?.model);
  const currentMeta = currentProvider && accountMeta.get(currentProvider.instanceId);
  const signIn = onSignInProvider ?? (isRemote ? undefined : setSignInTarget);

  return {
    ...data,
    t,
    tab,
    selectTab: (next: string) => { setActiveTab(next); setQuery(""); },
    query,
    setQuery,
    searching,
    crossAccount,
    items,
    favorites,
    toggleFavorite: (key: string) => setFavorites((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      writeFavoriteKeys(next);
      return next;
    }),
    reloadFavorites: () => setFavorites(readFavoriteKeys()),
    multiAccount: [...accountMeta.values()].some((meta) => meta.hasSiblingAccounts),
    activeProvider,
    activeMeta,
    activeQuota,
    showBanner: !searching && shouldShowAccountBanner(activeProvider, activeMeta, activeQuota),
    currentProvider,
    currentModel,
    /** The current pick's account badge, when its model needs one to be unambiguous. */
    currentBadge: currentMeta && needsAccountDisambiguation(currentMeta, currentModel, ambiguousModels) ? currentMeta.badgeLabel : null,
    signIn,
    /** Cross-account views name a row's account when it disambiguates the model or says something about it. */
    rowAccount: (item: ListedItem) => {
      const quota = quotasByInstanceId.get(item.provider.instanceId);
      const show = crossAccount && (item.meta.hasSiblingAccounts || isAmbiguousModel(item.model, listAmbiguity)
        || item.meta.availability !== "ready" || Boolean(quota) || (searching && providers.length > 1));
      const canSignIn = crossAccount && item.meta.availability === "sign-in" ? signIn : undefined;
      return { show, quota: show ? quota : undefined, signIn: canSignIn && (() => canSignIn(item.provider)) };
    },
    signInModal: signInTarget && (
      <ProviderSignInModal
        provider={signInTarget}
        accountLabel={accountMeta.get(signInTarget.instanceId)?.tabLabel ?? signInTarget.displayName}
        onClose={() => setSignInTarget(null)}
        onConnected={() => { setSignInTarget(null); void refresh(); }}
        t={t}
      />
    ),
  };
}

export type PickerState = ReturnType<typeof usePickerState>;

export function PickerBanner({ s, compact, className }: { s: PickerState; compact?: boolean; className?: string }) {
  if (!s.showBanner || !s.activeProvider || !s.activeMeta) return null;
  return (
    <ProviderAccountBanner
      provider={s.activeProvider}
      meta={s.activeMeta}
      quota={s.activeQuota}
      isRemote={s.isRemote}
      compact={compact}
      className={className}
      refreshing={s.refreshing}
      onSignIn={s.signIn}
      onRefresh={() => void s.refresh()}
      t={s.t}
    />
  );
}

/** The scrolling pill tabs: Favorites, then each account with its status dot or quota left. */
export function ProviderTabStrip({ s, compact, className }: { s: PickerState; compact?: boolean; className: string }) {
  const { t, tab, providers, accountMeta, quotasByInstanceId } = s;
  if (providers.length === 0) return null;
  const pill = (selected: boolean, size: string) => clsx(
    "model-tab inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full transition-colors",
    compact ? "quick-model-tab" : "model-mobile-tab",
    size,
    selected ? "bg-[var(--pill)] text-[var(--pill-fg)] font-medium" : "bg-[var(--bg-card)] text-muted hover:bg-[var(--bg-hover)] hover:text-fg",
  );
  const favorites = t("modelPicker.favorites");
  return (
    <div className={clsx("model-tab-strip flex shrink-0 gap-1.5 overflow-x-auto", className)} role="tablist" aria-label={t("modelPicker.providersAria")}>
      <button
        type="button"
        role="tab"
        aria-selected={tab === "favorites"}
        title={compact ? favorites : undefined}
        aria-label={compact ? favorites : undefined}
        className={pill(tab === "favorites", compact ? "size-8 justify-center p-0" : "px-3 text-xs")}
        onClick={() => s.selectTab("favorites")}
      >
        <Star size={compact ? 14 : 13} className={tab === "favorites" ? "fill-current" : ""} />
        {!compact && <span>{favorites}</span>}
      </button>
      {providers.map((p) => {
        const meta = accountMeta.get(p.instanceId)!;
        const quota = quotasByInstanceId.get(p.instanceId);
        const label = providerTabAriaLabel(meta, quota, t);
        return (
          <button
            key={p.instanceId}
            type="button"
            role="tab"
            aria-selected={tab === p.instanceId}
            data-provider-tab={p.instanceId}
            data-availability={meta.availability}
            title={label}
            aria-label={label}
            className={pill(tab === p.instanceId, compact ? "max-w-[190px] px-2.5 text-[12px]" : "max-w-[220px] px-3 text-xs")}
            onClick={() => s.selectTab(p.instanceId)}
          >
            <ProviderInstanceIcon driver={p.driver} displayName={meta.displayName} className="size-3.5" iconClassName="size-3.5" />
            <span className="truncate">{meta.tabLabel}</span>
            {meta.availability !== "ready"
              ? <span className={clsx("model-status-dot", `is-${meta.availability}`)} aria-hidden="true" />
              : quota && <span className={clsx("model-tab-quota", quotaTone(quota.primary))}>{quota.primary.remainingPercent}%</span>}
          </button>
        );
      })}
    </div>
  );
}

/** One listed model: the radio that picks it, its account line in cross-account views, sign-in, extras and a star. */
export function ModelRowShell({ s, item, selected, compact, button, onMouseLeave, children }: {
  s: PickerState;
  item: ListedItem;
  selected: boolean;
  compact?: boolean;
  button: ButtonHTMLAttributes<HTMLButtonElement> & { "aria-description"?: string };
  onMouseLeave?: () => void;
  children?: ReactNode;
}) {
  const { t } = s;
  const { model, provider, meta } = item;
  const ready = meta.availability === "ready";
  const account = s.rowAccount(item);
  const key = favoriteKey(provider.instanceId, model.slug);
  const favorite = s.favorites.has(key);
  const favoriteLabel = favorite ? t("modelPicker.removeFavorite") : t("modelPicker.addFavorite");
  const name = <>
    <span className={clsx("truncate", !compact && "model-name min-w-0 flex-1")}>{getDisplayModelName(model)}</span>
    {model.subProvider && <span className={clsx("shrink-0 truncate text-muted/75", compact ? "text-[11px]" : "model-subprovider text-xs")}>{model.subProvider}</span>}
  </>;
  return (
    <div
      className={clsx("group flex items-center gap-1 rounded-xl transition-colors hover:bg-[var(--bg-hover)]", compact ? clsx("pr-1", selected && "bg-[var(--bg-active)]") : "model-row-item w-full pr-1.5")}
      onMouseLeave={onMouseLeave}
    >
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        aria-disabled={!ready || undefined}
        disabled={!ready && !selected}
        data-instance-id={provider.instanceId}
        data-model-slug={model.slug}
        className={clsx(
          "flex min-w-0 flex-1 items-center gap-2 px-2.5 text-left",
          compact ? "quick-model-row-btn py-1.5 text-[13px]" : clsx("model-row rounded-xl py-2 transition-colors", selected && "bg-[var(--bg-active)]"),
        )}
        {...button}
      >
        {s.crossAccount && <ProviderInstanceIcon driver={provider.driver} displayName={provider.displayName} className="size-4 shrink-0 text-muted" iconClassName="size-4" />}
        {account.show ? (
          <span className="flex min-w-0 flex-1 flex-col">
            <span className={clsx("flex min-w-0 items-center", compact ? "gap-1.5" : "gap-2")}>{name}</span>
            <span className="model-row-meta" data-model-account={provider.instanceId}>
              <span className="truncate">{meta.tabLabel}</span>
              {!ready
                ? <AvailabilityPill availability={meta.availability} t={t} />
                : account.quota && <span className={clsx("model-quota-text shrink-0", quotaTone(account.quota.primary))}>· {formatQuotaWindowText(account.quota.primary, t)}</span>}
            </span>
          </span>
        ) : name}
        {selected && (compact ? <span aria-hidden="true" className="shrink-0 text-accent">✓</span> : <Check size={14} className="ml-auto shrink-0 text-primary" />)}
      </button>
      {account.signIn && (
        <button
          type="button"
          className={clsx("shrink-0 rounded-full bg-pill text-[11px] font-medium text-pill-fg hover:opacity-90", compact ? "px-2 py-0.5" : "px-2.5 py-1")}
          data-provider-signin={provider.instanceId}
          aria-label={t("modelPicker.signInAria", { account: meta.tabLabel })}
          onClick={account.signIn}
        >
          {t("modelPicker.signInAction")}
        </button>
      )}
      {children}
      <button
        type="button"
        className={clsx(
          "shrink-0 rounded-lg",
          compact ? "quick-model-star p-1 transition-opacity" : "model-star p-1.5 transition-all",
          favorite ? "text-amber-400 opacity-100" : "text-muted opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-foreground",
        )}
        onClick={() => s.toggleFavorite(key)}
        aria-label={favoriteLabel}
        title={favoriteLabel}
      >
        <Star size={compact ? 13 : 14} className={favorite ? "fill-amber-400" : ""} />
      </button>
    </div>
  );
}

/** What the list says instead of models: loading, a load error, no providers, or an empty tab or search. */
export function PickerListEmpty({ s, compact }: { s: PickerState; compact?: boolean }) {
  const { t, providers, isRemote } = s;
  const box = clsx("flex flex-col items-center justify-center gap-2 text-center text-muted", compact ? "p-6 text-[12.5px]" : "p-8 text-[13px]");
  const title = compact ? "text-fg" : "text-sm font-medium text-fg";
  const detail = "max-w-[240px] text-xs";
  if (s.loading && providers.length === 0) {
    return <div className={clsx(box, "flex-row")} role="status"><Spinner size={compact ? 13 : 14} /><span>{t("modelPicker.loadingRemote")}</span></div>;
  }
  if (s.error && providers.length === 0) {
    return (
      <div className={box} role="alert">
        <span className={title}>{t("modelPicker.remoteError")}</span>
        {!compact && <span className={clsx(detail, "break-words")}>{s.error}</span>}
        <Pill variant="soft" className={compact ? "h-7 px-3 text-[12px]" : undefined} disabled={s.refreshing} onClick={() => void s.refresh()}>
          {s.refreshing ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
          {t("common.retry")}
        </Pill>
      </div>
    );
  }
  if (providers.length === 0) {
    return (
      <div className={box}>
        <span className={title}>{isRemote ? t("modelPicker.noRemoteProviders") : t("modelPicker.noProvidersTitle")}</span>
        {!compact && !isRemote && <span className={detail}>{t("modelPicker.noProvidersDesc")}</span>}
      </div>
    );
  }
  if (s.items.length > 0) return null;
  if (s.tab === "favorites" && !s.searching) {
    return compact ? <p className={box}>{t("modelPicker.noFavoritesShort")}</p> : (
      <div className={box}>
        <Star size={24} className="opacity-40" />
        <span className={title}>{t("modelPicker.noFavoritesTitle")}</span>
        <span className={detail}>{t("modelPicker.noFavoritesDesc")}</span>
      </div>
    );
  }
  if (s.searching) return <p className={box}>{t("modelPicker.noMatches", { query: s.query })}</p>;
  return s.activeMeta?.availability === "ready" ? <p className={box}>{t("modelPicker.noAccountModels")}</p> : null;
}

function ModelSheet({
  value,
  onChange,
  onClose,
  title,
  note,
  confirmStep,
  threadId,
  environmentId,
  onSignInProvider,
}: {
  value: ModelSelection | null;
  onChange: (selection: ModelSelection) => void;
  onClose: () => void;
  title: string;
  note?: string;
  confirmStep?: ModelConfirmStep;
  threadId?: string | null;
  environmentId?: string | null;
  onSignInProvider?: (provider: Provider) => void;
}) {
  const s = usePickerState({ value, threadId, environmentId, onSignInProvider });
  const { t, providers, allScopedProviders, accountMeta, quotasByInstanceId, tab, currentModel, currentBadge } = s;
  // The step keeps the pick that waits for the caller; leaving it restores the list and its focus.
  const [stepSelection, setStepSelection] = useState<ModelSelection | null>(null);
  const [stepBusy, setStepBusy] = useState(false);
  const [stepError, setStepError] = useState("");
  const stepTitle = useRef<HTMLHeadingElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const returning = useRef(false);
  useEffect(() => { if (stepSelection) stepTitle.current?.focus(); }, [stepSelection]);
  useEffect(() => { if (!stepSelection && returning.current) { returning.current = false; search.current?.focus(); } }, [stepSelection]);

  const { descriptors, selectDescriptors, booleanDescriptors } = getSelectedTraits(currentModel, value?.options);
  const hasTraits = selectDescriptors.length > 0 || booleanDescriptors.length > 0;

  const pick = ({ provider, model }: ListedItem) => {
    if (provider.instanceId === value?.instanceId && model.slug === value?.model) {
      // Picking what is already set changes nothing, so there is nothing to confirm.
      if (confirmStep) onClose();
      return;
    }
    if (!isProviderReady(provider)) return;
    const selection = selectionForModel(provider.instanceId, model, model.slug, provider.instanceId === value?.instanceId ? value?.options : undefined);
    if (confirmStep) { setStepError(""); setStepSelection(selection); return; }
    onChange(selection);
  };
  const backToModels = () => { returning.current = true; setStepSelection(null); setStepError(""); };
  const runStep = async () => {
    if (!stepSelection || !confirmStep || stepBusy || confirmStep.unavailable) return;
    setStepBusy(true); setStepError("");
    try { await confirmStep.onConfirm(stepSelection); onClose(); }
    catch (cause) { setStepError(cause instanceof Error ? cause.message : t("modelPicker.applyError")); }
    finally { setStepBusy(false); }
  };

  const setTrait = (id: string, trait: string | boolean) => {
    if (value) onChange({ ...value, options: buildProviderOptionSelectionsFromDescriptors(replaceDescriptorCurrentValue(descriptors, id, trait)) });
  };
  const traitsHeading = (className: string, nameClassName: string) => (
    <div className={className}>
      <span className={nameClassName}>{currentModel ? getDisplayModelName(currentModel) : t("modelPicker.optionsHeading")}</span>
      {currentBadge && <span className="model-account-tag">{currentBadge}</span>}
    </div>
  );
  const traitSwitches = (className?: string) => booleanDescriptors.map((descriptor) => (
    <div key={descriptor.id} className={clsx("model-switch flex items-center justify-between py-1 text-xs", className)}>
      <span className="text-muted-foreground">{descriptor.label}</span>
      <Switch checked={descriptor.currentValue === true} onChange={(checked) => setTrait(descriptor.id, checked)} label={descriptor.label} />
    </div>
  ));
  const railButton = (id: string, label: string) => ({
    type: "button" as const,
    role: "tab",
    "aria-selected": tab === id,
    title: label,
    "aria-label": label,
    onClick: () => s.selectTab(id),
    className: clsx(
      "model-sidebar-btn model-tab size-9 shrink-0 rounded-xl flex items-center justify-center transition-colors",
      tab === id ? "bg-[var(--pill)] text-[var(--pill-fg)] shadow-xs" : "text-muted hover:bg-[var(--bg-hover)] hover:text-foreground",
    ),
  });

  return (
    <Modal onClose={() => { if (!stepBusy) onClose(); }} title={title} className={clsx("model-sheet w-full max-w-[calc(100vw-2rem)]", hasTraits ? "sm:w-[620px]" : "sm:w-[460px]")}>
      {note && !stepSelection && <p className="shrink-0 border-b border-line px-4 py-2 text-[12px] leading-relaxed text-muted">{note}</p>}
      <div className={clsx("dialog-body flex flex-col sm:flex-row p-0 overflow-hidden", stepSelection ? "h-auto" : "h-[480px] max-h-[75vh]")}>
        {/* Desktop: an icon rail of accounts */}
        {providers.length > 0 && !stepSelection && (
          <div className="hidden sm:flex flex-col w-12 shrink-0 border-r border-line bg-[var(--bg-card)]/40 p-1.5 gap-1.5 items-center overflow-y-auto" role="tablist" aria-label={t("modelPicker.providersAria")}>
            <button {...railButton("favorites", t("modelPicker.favorites"))}>
              <Star size={17} className={tab === "favorites" ? "fill-current" : ""} />
              <span className="sr-only">{t("modelPicker.favorites")}</span>
            </button>
            <div className="w-5 h-px bg-line my-0.5 shrink-0" />
            {providers.map((p) => {
              const meta = accountMeta.get(p.instanceId)!;
              const quota = quotasByInstanceId.get(p.instanceId);
              const dotTone = meta.availability !== "ready" ? `is-${meta.availability}` : quotaTone(quota?.primary);
              return (
                <button key={p.instanceId} {...railButton(p.instanceId, providerTabAriaLabel(meta, quota, t))} data-provider-tab={p.instanceId} data-availability={meta.availability}>
                  <ProviderInstanceIcon driver={p.driver} displayName={meta.displayName} className="size-5" iconClassName="size-5" />
                  {meta.hasSiblingAccounts && <span className="model-sidebar-mark" aria-hidden="true">{meta.shortMark}</span>}
                  {dotTone && <span className={clsx("model-status-dot model-sidebar-dot", dotTone)} aria-hidden="true" />}
                  <span className="sr-only">{meta.tabLabel}</span>
                </button>
              );
            })}
          </div>
        )}

        {!stepSelection && <ProviderTabStrip s={s} className="sm:hidden p-2 border-b border-line" />}

        {/* Center: search, account summary and models, or the confirmation step that replaces them after a pick */}
        <div className="flex-1 min-w-0 flex flex-col p-3 gap-2 overflow-hidden">
          {stepSelection && confirmStep ? <>
            <h3 ref={stepTitle} tabIndex={-1} className="shrink-0 text-[14px] font-semibold outline-none">{confirmStep.title}</h3>
            <div className="flex min-w-0 items-center gap-2 rounded-xl bg-card px-2.5 py-2 text-[13px]">
              <ModelLabel value={stepSelection} wrap providers={allScopedProviders} threadId={threadId} environmentId={environmentId} />
            </div>
            <p className="shrink-0 text-[13px] leading-relaxed text-muted">{confirmStep.describe(stepSelection)}</p>
            {confirmStep.unavailable && <p className="shrink-0 text-[13px] text-muted">{confirmStep.unavailable}</p>}
            {stepError && <p role="alert" className="shrink-0 break-words rounded-xl bg-card px-2.5 py-2 text-[13px] text-danger">{stepError}</p>}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Pill disabled={stepBusy || !!confirmStep.unavailable} onClick={() => void runStep()}>{stepBusy ? (confirmStep.busyLabel ?? t("common.saving")) : confirmStep.actionLabel}</Pill>
              <Pill variant="soft" disabled={stepBusy} onClick={backToModels}>{t("common.back")}</Pill>
            </div>
          </> : <>
            <input
              ref={search}
              className="model-search shrink-0"
              value={s.query}
              onChange={(e) => s.setQuery(e.target.value)}
              placeholder={s.multiAccount ? t("modelPicker.searchAccountsPlaceholder") : t("modelPicker.searchPlaceholder")}
              aria-label={t("modelPicker.searchPlaceholder")}
            />
            <PickerBanner s={s} />
            <div className="model-list flex-1 min-h-0 overflow-y-auto" role="radiogroup" aria-label={t("modelPicker.modelsAria")}>
              {s.items.map((item) => (
                <ModelRowShell key={`${item.provider.instanceId}:${item.model.slug}`} s={s} item={item} selected={isPicked(value, item)} button={{ onClick: () => pick(item) }} />
              ))}
              <PickerListEmpty s={s} />
            </div>

            {!s.isRemote && (
              <div className="shrink-0 border-t border-line pt-1.5">
                <AddProviderButton onConnected={() => void s.refresh()} className="w-full justify-start" />
              </div>
            )}

            {/* Mobile: options under the list */}
            {hasTraits && (
              <div className="sm:hidden border-t border-line pt-2.5 mt-1 flex flex-col gap-2 shrink-0">
                {traitsHeading("flex items-center gap-1.5 text-xs font-medium text-muted", "truncate")}
                {selectDescriptors.map((descriptor) => (
                  <div key={descriptor.id} className="flex flex-col gap-1">
                    <span className="text-xs text-muted">{descriptor.label}</span>
                    <div className="model-choices flex flex-wrap gap-1.5">
                      {descriptor.options.map((option) => {
                        const active = getDescriptorStringValue(descriptor) === option.id;
                        return (
                          <button key={option.id} type="button" className={clsx("model-choice", active && "active")} aria-pressed={active} onClick={() => setTrait(descriptor.id, option.id)}>
                            {option.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
                {traitSwitches()}
              </div>
            )}
          </>}
        </div>

        {/* Desktop: options in a side column */}
        {hasTraits && !stepSelection && (
          <div className="model-traits-col hidden sm:flex flex-col w-52 shrink-0 border-l border-line p-3 gap-3 overflow-y-auto bg-[var(--bg-card)]/20">
            {traitsHeading("flex flex-wrap items-center gap-1.5 px-1", "text-xs font-semibold text-muted tracking-wide uppercase")}
            {selectDescriptors.map((descriptor) => (
              <div key={descriptor.id} className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted px-1">{descriptor.label}</span>
                <div className="flex flex-col gap-0.5">
                  {descriptor.options.map((option) => {
                    const active = getDescriptorStringValue(descriptor) === option.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={clsx(
                          "model-trait-row flex items-center justify-between w-full px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left",
                          active ? "bg-[var(--pill)] text-[var(--pill-fg)] font-medium" : "hover:bg-[var(--bg-hover)] text-muted-foreground",
                        )}
                        onClick={() => setTrait(descriptor.id, option.id)}
                      >
                        <span>{option.label}</span>
                        <div className="flex items-center gap-1.5">
                          {option.isDefault && (
                            <span className={clsx("text-[10px] uppercase tracking-wider", active ? "opacity-75" : "text-muted")}>
                              {t("common.default")}
                            </span>
                          )}
                          {active && <Check size={13} className="shrink-0" />}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
            {traitSwitches("px-1")}
          </div>
        )}
      </div>
      {s.signInModal}
    </Modal>
  );
}
