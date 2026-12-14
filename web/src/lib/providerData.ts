import { allT3Clients, environmentT3, type t3 } from "./t3";
import { workspaceClient, workspaceEnvironment } from "./workspaceTransport";

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
export function providerRecords(value: unknown): Record<string, unknown>[] {
  if (!isRecord(value) || !Array.isArray(value.providers)) throw new Error("Provider information is unavailable.");
  return value.providers.filter(isRecord);
}

export type ProviderDataScope = {
  threadId?: string | null;
  environmentId?: string | null;
};

type Listener = { onData: (value: unknown) => void; onError: (error: unknown) => void };
type Client = ReturnType<typeof workspaceClient>;
type Reader = { listeners: Set<Listener>; latest?: unknown; stop: () => void };
const readers = new WeakMap<Client, Reader>();

function scopeEnvironmentId(scope?: ProviderDataScope | string | null): string | undefined {
  if (typeof scope === "string") return workspaceEnvironment(scope);
  if (!scope) return undefined;
  if (scope.threadId) return workspaceEnvironment(scope.threadId);
  const env = scope.environmentId?.trim();
  return env && env !== "local" ? env : undefined;
}

function existingClientForScope(scope?: ProviderDataScope | string | null): Client | undefined {
  const env = scopeEnvironmentId(scope);
  return allT3Clients().find((client) => client.environmentId === env);
}

function clientForScope(scope?: ProviderDataScope | string | null): Client {
  if (typeof scope === "string" || scope === null || scope === undefined) {
    return workspaceClient(scope ?? null);
  }
  if (scope.threadId) return workspaceClient(scope.threadId);
  const env = scope.environmentId?.trim();
  if (env && env !== "local") return environmentT3(env);
  return workspaceClient(null);
}

/** Return the most recent cached server config / providerStatuses payload for a machine without opening a subscription or socket. */
export function peekProviderData(scope?: ProviderDataScope | string | null): unknown {
  try {
    const client = existingClientForScope(scope);
    return client ? readers.get(client)?.latest : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a live config subscription already exists for the scoped machine (side-effect-free). */
export function hasProviderDataSubscription(scope?: ProviderDataScope | string | null): boolean {
  try {
    const client = existingClientForScope(scope);
    return client ? readers.has(client) : false;
  } catch {
    return false;
  }
}

/** One config subscription per machine for Skills, setup, model pickers, and quota badges. */
export function watchProviderDataForScope(
  onData: Listener["onData"],
  onError: Listener["onError"],
  scope?: ProviderDataScope | string | null,
) {
  let client: Client;
  try { client = clientForScope(scope); } catch (error) { onError(error); return () => {}; }
  const listener = { onData, onError };
  let reader = readers.get(client);
  if (!reader) {
    reader = { listeners: new Set([listener]), stop: () => {} };
    readers.set(client, reader);
    reader.stop = subscribe(client, reader);
  } else {
    reader.listeners.add(listener);
    if (reader.latest !== undefined) onData(reader.latest);
  }
  const owner = reader;
  return () => {
    if (!owner.listeners.delete(listener) || owner.listeners.size) return;
    readers.delete(client);
    owner.stop();
  };
}

/** One config subscription per machine for Skills, setup and all quota badges. */
export function watchProviderData(onData: Listener["onData"], onError: Listener["onError"], threadId: string | null = null) {
  return watchProviderDataForScope(onData, onError, threadId);
}

function subscribe(client: Client, reader: Reader) {
  let revision = 0;
  let stream: ReturnType<typeof t3.stream> | undefined;
  const publish = (value: unknown) => {
    reader.latest = value;
    for (const listener of reader.listeners) listener.onData(value);
  };
  const error = (cause: unknown) => {
    for (const listener of reader.listeners) listener.onError(cause);
  };
  const start = () => {
    const current = ++revision;
    stream?.cancel();
    let pushed = false;
    void client.call<unknown>("server.getConfig").then(value => {
      if (current === revision && !pushed) publish(value);
    }).catch(cause => { if (current === revision && !pushed) error(cause); });
    stream = client.stream("subscribeServerConfig", {}, (event: unknown) => {
      if (current !== revision || !isRecord(event)) return;
      if (event.type !== "snapshot" && event.type !== "providerStatuses") return;
      pushed = true;
      const next = event.type === "snapshot"
        ? event.config
        : isRecord(event.payload) && isRecord(reader.latest) && !("settings" in event.payload) && "settings" in reader.latest
          ? { ...event.payload, settings: reader.latest.settings }
          : event.payload;
      publish(next);
    });
    void stream.done.catch(cause => { if (current === revision) error(cause); });
  };
  const reconnect = client.onReconnect(start);
  start();
  return () => { revision++; reconnect(); stream?.cancel(); };
}
