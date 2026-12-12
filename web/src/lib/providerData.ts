import type { t3 } from "./t3";
import { workspaceClient } from "./workspaceTransport";

export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
export function providerRecords(value: unknown): Record<string, unknown>[] {
  if (!isRecord(value) || !Array.isArray(value.providers)) throw new Error("Provider information is unavailable.");
  return value.providers.filter(isRecord);
}

type Listener = { onData: (value: unknown) => void; onError: (error: unknown) => void };
type Client = ReturnType<typeof workspaceClient>;
type Reader = { listeners: Set<Listener>; latest?: unknown; stop: () => void };
const readers = new WeakMap<Client, Reader>();

/** One config subscription per machine for Skills, setup and all quota badges. */
export function watchProviderData(onData: Listener["onData"], onError: Listener["onError"], threadId: string | null = null) {
  let client: Client;
  try { client = workspaceClient(threadId); } catch (error) { onError(error); return () => {}; }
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
      publish(event.type === "snapshot" ? event.config : event.payload);
    });
    void stream.done.catch(cause => { if (current === revision) error(cause); });
  };
  const reconnect = client.onReconnect(start);
  start();
  return () => { revision++; reconnect(); stream?.cancel(); };
}
