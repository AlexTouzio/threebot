import { useCallback, useEffect, useMemo, useState } from "react";
import {
  buildAccountQuotaMap,
  buildProviderAccountMeta,
  findAmbiguousModels,
  resolveAuthoritativeProviders,
  resolvePickerProviders,
  type AccountQuotaSummary,
  type AmbiguousModelIndex,
  type ProviderAccountMeta,
} from "./modelPicker";
import {
  hasProviderDataSubscription,
  isRecord,
  peekProviderData,
  watchProviderDataForScope,
} from "./providerData";
import { environmentT3 } from "./t3";
import type { Machine, Provider, ProviderModelPreferences } from "./types";
import {
  loadNormalizedProviderLimits,
  mergeProviderUsageWithConfig,
  parseProviderUsageLimits,
  peekCachedProviderLimits,
  subscribeUsageDashboardInvalidation,
  type ParsedProviderLimit,
} from "./usageApi";
import { workspaceEnvironment } from "./workspaceTransport";
import { refreshProviders, useApp } from "../store";

export type ModelPickerScope = {
  threadId?: string | null;
  environmentId?: string | null;
};

type ScopedConfigSnapshot = {
  providers: Provider[] | null;
  preferences: ProviderModelPreferences | null;
  rawConfig: unknown;
};

const REMOTE_LOAD_ERROR = "Couldn't load models from this machine.";

function parseScopedConfig(value: unknown): ScopedConfigSnapshot {
  if (!isRecord(value)) return { providers: null, preferences: null, rawConfig: null };
  const providers = Array.isArray(value.providers)
    ? (value.providers.filter(
        (entry): entry is Provider => isRecord(entry) && typeof entry.instanceId === "string" && entry.instanceId.length > 0,
      ) as Provider[])
    : null;
  const settings = isRecord(value.settings) ? value.settings : null;
  const preferences =
    settings && isRecord(settings.providerModelPreferences)
      ? (settings.providerModelPreferences as ProviderModelPreferences)
      : null;
  return { providers, preferences, rawConfig: value };
}

/** A partial push (a status delta without settings) keeps what it leaves out. */
const mergeScopedConfig = (value: unknown) => (prev: ScopedConfigSnapshot): ScopedConfigSnapshot => {
  const next = parseScopedConfig(value);
  return {
    providers: next.providers ?? prev.providers,
    preferences: next.preferences ?? prev.preferences,
    rawConfig: next.rawConfig ?? prev.rawConfig,
  };
};

const readyOf = (providers: readonly Provider[]) => providers.filter((provider) => provider.enabled && provider.status === "ready");

/** Resolve whether a picker scope targets the local machine (`undefined`) or a remote `environmentId`. */
export function resolveScopeEnvironmentId(
  scope: ModelPickerScope | undefined,
  machines: readonly Machine[] | null | undefined,
): string | undefined {
  if (!scope) return undefined;
  const env = scope.threadId ? workspaceEnvironment(scope.threadId) : scope.environmentId?.trim();
  if (!env || (!scope.threadId && env === "local")) return undefined;
  if (machines?.some((machine) => machine.local && machine.environmentId === env)) return undefined;
  return env;
}

export type ScopedModelLabelData = {
  isRemote: boolean;
  providers: Provider[];
  preferences: ProviderModelPreferences;
  accountMeta: Map<string, ProviderAccountMeta>;
  ambiguousModels: AmbiguousModelIndex;
};

/**
 * Lightweight, zero-fetch lookup for `ModelLabel` triggers and confirmation badges.
 * Preserves strict local/remote scoping without opening sockets or HTTP requests while closed.
 * `watch` keeps the remote machine's shared config subscription open while mounted (a screen that
 * edits that machine's models, not a label).
 */
export function useScopedModelLabelData({
  threadId,
  environmentId,
  providersOverride,
  watch = false,
}: ModelPickerScope & { providersOverride?: readonly Provider[]; watch?: boolean } = {}): ScopedModelLabelData {
  const storeProviders = useApp((s) => s.providers);
  const storeAllProviders = useApp((s) => s.allProviders);
  const storePreferences = useApp((s) => s.providerModelPreferences);
  const machines = useApp((s) => s.machines);

  const remoteEnvId = resolveScopeEnvironmentId({ threadId, environmentId }, machines);
  const isRemote = remoteEnvId !== undefined;
  const [, setRevision] = useState(0);
  useEffect(() => {
    if (!watch || !isRemote) return;
    return watchProviderDataForScope(() => setRevision((count) => count + 1), () => {}, { threadId, environmentId: remoteEnvId });
  }, [watch, isRemote, threadId, remoteEnvId]);

  // The shared per-machine cache, read on every render: a picker that opened since then filled it.
  const remoteRaw = isRemote && !providersOverride ? peekProviderData({ threadId, environmentId: remoteEnvId }) : undefined;
  const remoteSnapshot = useMemo(() => (isRemote && !providersOverride ? parseScopedConfig(remoteRaw) : null), [isRemote, providersOverride, remoteRaw]);

  const providers = useMemo(() => {
    if (providersOverride) return [...providersOverride];
    if (isRemote) return remoteSnapshot?.providers ?? [];
    return resolveAuthoritativeProviders(storeAllProviders, storeProviders);
  }, [providersOverride, isRemote, remoteSnapshot, storeAllProviders, storeProviders]);

  const preferences = useMemo(
    () => (isRemote ? (remoteSnapshot?.preferences ?? {}) : storePreferences),
    [isRemote, remoteSnapshot, storePreferences],
  );

  const accountMeta = useMemo(() => buildProviderAccountMeta(providers), [providers]);
  const ambiguousModels = useMemo(() => findAmbiguousModels(providers, preferences), [providers, preferences]);

  return { isRemote, providers, preferences, accountMeta, ambiguousModels };
}

export type ModelPickerData = {
  isRemote: boolean;
  /** Visible providers for picker tabs & lists (ready first, then enabled non-ready, plus selected disabled). */
  providers: Provider[];
  /** All known providers in scope (used for `ModelLabel` & traits lookup). */
  allScopedProviders: Provider[];
  preferences: ProviderModelPreferences;
  accountMeta: Map<string, ProviderAccountMeta>;
  quotasByInstanceId: Map<string, AccountQuotaSummary>;
  ambiguousModels: AmbiguousModelIndex;
  loading: boolean;
  error: string | null;
  refreshing: boolean;
  refresh: () => Promise<void>;
};

/**
 * Provider, availability and quota data for an open picker (mount it only while open).
 * - Local scope uses the shared `usageApi` normalized dashboard cache + `providerData` subscription (no redundant fetches).
 * - Remote scope reads ONLY the remote machine's `server.getConfig` / `subscribeServerConfig` (never local quotas or accounts).
 */
export function useModelPickerData({
  threadId,
  environmentId,
  selectedInstanceId,
}: ModelPickerScope & { selectedInstanceId?: string | null }): ModelPickerData {
  const storeProviders = useApp((s) => s.providers);
  const storeAllProviders = useApp((s) => s.allProviders);
  const storePreferences = useApp((s) => s.providerModelPreferences);
  const auth = useApp((s) => s.auth);
  const connection = useApp((s) => s.connection);
  const offline = useApp((s) => s.offline);
  const machines = useApp((s) => s.machines);

  const remoteEnvId = resolveScopeEnvironmentId({ threadId, environmentId }, machines);
  const isRemote = remoteEnvId !== undefined;
  const peekScoped = () => parseScopedConfig(peekProviderData(isRemote ? { threadId, environmentId: remoteEnvId } : null));

  const [scopedConfig, setScopedConfig] = useState<ScopedConfigSnapshot>(peekScoped);
  const [dashboardLimits, setDashboardLimits] = useState<ParsedProviderLimit[] | null>(() => (isRemote ? null : peekCachedProviderLimits()));
  const [remoteLoading, setRemoteLoading] = useState(() => isRemote && !scopedConfig.providers);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [tick, setTick] = useState(0);

  // Reset the scoped snapshot cleanly when switching between local and remote machines.
  useEffect(() => {
    const cached = peekScoped();
    setScopedConfig(cached);
    setRemoteError(null);
    setRemoteLoading(isRemote && !cached.providers);
    setDashboardLimits(isRemote ? null : peekCachedProviderLimits());
  }, [isRemote, threadId, remoteEnvId]);

  // Subscribe to the single shared per-machine config watcher.
  useEffect(() => {
    if (!isRemote && connection !== "open" && !hasProviderDataSubscription(null)) return;
    let live = true;
    if (isRemote && !peekScoped().providers) setRemoteLoading(true);
    const stop = watchProviderDataForScope(
      (value) => {
        if (!live) return;
        setScopedConfig(mergeScopedConfig(value));
        if (isRemote) {
          setRemoteLoading(false);
          setRemoteError(null);
        }
      },
      (cause) => {
        if (!live || !isRemote) return;
        setRemoteLoading(false);
        setRemoteError(cause instanceof Error ? cause.message : REMOTE_LOAD_ERROR);
      },
      isRemote ? { threadId, environmentId: remoteEnvId } : null,
    );
    return () => {
      live = false;
      stop();
    };
  }, [isRemote, connection, threadId, remoteEnvId]);

  // Local normalized quota limits: read from the shared `usageApi` dashboard cache without duplicate fetches.
  useEffect(() => {
    if (isRemote) return;
    const cached = peekCachedProviderLimits();
    if (cached) setDashboardLimits(cached);
    if (auth !== "ready" || offline) return;
    let live = true;
    const load = (refresh: boolean) => {
      void loadNormalizedProviderLimits({ refresh }).then(
        (answer) => { if (live && answer.supported) setDashboardLimits(answer.providers); },
        () => {},
      );
    };
    if (!cached) load(false);
    const unsub = subscribeUsageDashboardInvalidation(() => load(true));
    return () => {
      live = false;
      unsub();
    };
  }, [isRemote, auth, offline]);

  // Remote scope, or a live local connection, lists the scoped config; otherwise the store.
  const fromConfig = isRemote || Boolean(scopedConfig.providers && connection === "open");
  const allScopedProviders = useMemo(() => {
    if (isRemote) return scopedConfig.providers ?? [];
    if (scopedConfig.providers && (connection === "open" || (storeAllProviders.length === 0 && storeProviders.length === 0))) {
      return scopedConfig.providers;
    }
    return resolveAuthoritativeProviders(storeAllProviders, storeProviders);
  }, [isRemote, scopedConfig.providers, connection, storeAllProviders, storeProviders]);

  const providers = useMemo(
    () => fromConfig
      ? resolvePickerProviders(allScopedProviders, readyOf(allScopedProviders), selectedInstanceId)
      : resolvePickerProviders(storeAllProviders, storeProviders, selectedInstanceId),
    [fromConfig, allScopedProviders, storeAllProviders, storeProviders, selectedInstanceId],
  );

  const preferences = useMemo(
    () => (isRemote ? (scopedConfig.preferences ?? {}) : (connection === "open" && scopedConfig.preferences) || storePreferences),
    [isRemote, connection, scopedConfig.preferences, storePreferences],
  );

  const quotasByInstanceId = useMemo(() => {
    void tick;
    const configPayload = scopedConfig.rawConfig ?? { providers: allScopedProviders };
    const limits = !isRemote && dashboardLimits !== null
      ? mergeProviderUsageWithConfig(dashboardLimits, configPayload)
      : parseProviderUsageLimits(configPayload);
    return buildAccountQuotaMap(limits, Date.now());
  }, [isRemote, dashboardLimits, scopedConfig.rawConfig, allScopedProviders, tick]);

  const hasAnyResetTimer = useMemo(
    () => Array.from(quotasByInstanceId.values()).some((summary) => summary.windows.some((win) => win.resetsAt !== null)),
    [quotasByInstanceId],
  );

  // Tick reset countdowns every 30s only while at least one window has a reset timestamp.
  useEffect(() => {
    if (!hasAnyResetTimer) return;
    const timer = setInterval(() => setTick((count) => count + 1), 30_000);
    return () => clearInterval(timer);
  }, [hasAnyResetTimer]);

  const accountMeta = useMemo(() => buildProviderAccountMeta(providers), [providers]);
  const ambiguousModels = useMemo(() => findAmbiguousModels(providers, preferences), [providers, preferences]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      if (remoteEnvId) {
        const client = environmentT3(remoteEnvId);
        await client.call("server.refreshProviders", {}).catch(() => null);
        setScopedConfig(mergeScopedConfig(await client.call<unknown>("server.getConfig", {})));
        setRemoteError(null);
      } else {
        await refreshProviders().catch(() => null);
        if (auth === "ready" && !offline) {
          const refreshed = await loadNormalizedProviderLimits({ refresh: true }).catch(() => null);
          if (refreshed?.supported) setDashboardLimits(refreshed.providers);
        }
      }
    } catch (cause) {
      if (remoteEnvId) setRemoteError(cause instanceof Error ? cause.message : REMOTE_LOAD_ERROR);
    } finally {
      setRefreshing(false);
    }
  }, [remoteEnvId, auth, offline]);

  return {
    isRemote,
    providers,
    allScopedProviders,
    preferences,
    accountMeta,
    quotasByInstanceId,
    ambiguousModels,
    loading: isRemote && remoteLoading,
    error: isRemote && providers.length === 0 ? remoteError : null,
    refreshing,
    refresh,
  };
}
