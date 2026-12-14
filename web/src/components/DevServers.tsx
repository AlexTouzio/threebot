import { useEffect, useState } from "react";
import { Modal } from "./ui";
import type { Bot } from "../lib/types";
import { copyText } from "../lib/t3";
import { memberSession } from "../lib/teamRole";

type Server = { id: string; bot: string; project: string; machine: string; port: number; status: "running" | "stopped" | "unavailable"; urls: { kind: "localhost" | "lan" | "tailscale"; url: string }[]; logs: string | null };
type State = { status: "available" | "unavailable"; servers: Server[] };

const POLL_MS = 10_000;
const COPY_MESSAGE_MS = 2000;

/**
 * Discovery is one machine-wide query, so every surface reads the same cache: the header pill and
 * the Details row used to poll `/api/dev-servers` on two independent timers. One timer runs while
 * anything is subscribed, skips hidden tabs, and refreshes as soon as the tab is visible again.
 */
let cache: State = { status: "unavailable", servers: [] };
let inflight: AbortController | undefined;
let timer: number | undefined;
const listeners = new Set<() => void>();

const visible = () => document.visibilityState === "visible";
const publish = (next: State) => { cache = next; for (const listener of listeners) listener(); };

async function refresh() {
  if (!visible()) return;
  // Dev server discovery covers every Bot on this machine: admins only in team mode.
  if (memberSession()) { publish({ status: "unavailable", servers: [] }); return; }
  inflight?.abort();
  const request = new AbortController();
  inflight = request;
  try {
    const res = await fetch("/api/dev-servers", { cache: "no-store", signal: request.signal });
    if (!res.ok) throw new Error("Discovery unavailable");
    const value = await res.json() as State;
    if (inflight === request) publish({ status: value.status, servers: value.servers });
  } catch (error) {
    // A superseded request says nothing about the current one; an aborted one usually is superseded.
    if (inflight !== request || (error instanceof DOMException && error.name === "AbortError")) return;
    publish({ status: "unavailable", servers: [] });
  }
}

function wake() { if (visible()) void refresh(); }

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    void refresh();
    timer = window.setInterval(() => void refresh(), POLL_MS);
    document.addEventListener("visibilitychange", wake);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    if (timer !== undefined) window.clearInterval(timer);
    timer = undefined;
    document.removeEventListener("visibilitychange", wake);
    inflight?.abort();
    inflight = undefined;
  };
}

const stateFor = (slug: string): State => ({ status: cache.status, servers: cache.servers.filter((server) => server.bot === slug) });

export function useDevServers(bot: Bot) {
  const [state, setState] = useState(() => stateFor(bot.slug));
  useEffect(() => {
    const sync = () => setState(stateFor(bot.slug));
    sync();
    return subscribe(sync);
  }, [bot.slug]);
  return state;
}

/** A discovered process counts only while it runs; a stopped entry keeps a stale address. */
export function runningServers(state: State) {
  return state.servers.filter((server) => server.status === "running");
}

export function DevServerPill({ bot }: { bot: Bot }) {
  const state = useDevServers(bot);
  const [open, setOpen] = useState(false);
  const running = runningServers(state);
  if (!running.length) return null;
  const visibleText = running.length === 1 ? `:${running[0].port}` : `${running.length} servers`;
  return <><button type="button" aria-label={`${visibleText}, open dev servers status`} onClick={() => setOpen(true)} className="hidden h-8 min-h-8 items-center justify-center rounded-full border border-line bg-chat px-3 text-[12px] text-fg hover:bg-hover pointer-coarse:h-11 pointer-coarse:min-h-11 sm:flex">{visibleText}</button>{open && <DevServersSheet state={state} onClose={() => setOpen(false)} />}</>;
}

export function DevServersRow({ bot }: { bot: Bot }) {
  const state = useDevServers(bot);
  const [open, setOpen] = useState(false);
  const running = runningServers(state);
  if (!running.length) return null;
  return <><button type="button" onClick={() => setOpen(true)} className="flex min-h-11 w-full items-center justify-between gap-3 rounded-2xl bg-card px-3.5 py-3 text-left text-[13px] hover:bg-hover"><span>Dev servers</span><span className="flex items-center gap-2 text-muted"><span aria-hidden="true" className="size-2 rounded-full bg-success" />{`${running.length} running`}</span></button>{open && <DevServersSheet state={state} onClose={() => setOpen(false)} />}</>;
}

export function DevServersSheet({ state, onClose }: { state: State; onClose: () => void }) {
  const [copyMessage, setCopyMessage] = useState("");
  useEffect(() => {
    if (!copyMessage) return;
    const reset = window.setTimeout(() => setCopyMessage(""), COPY_MESSAGE_MS);
    return () => window.clearTimeout(reset);
  }, [copyMessage]);
  const close = () => { setCopyMessage(""); onClose(); };
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  return <Modal title="Dev servers" onClose={close} className="w-full max-w-xl"><div className="space-y-5 p-4 text-[13px]">
    {state.status === "unavailable" && <p>Server discovery is unavailable on this machine.</p>}
    {state.status === "available" && !state.servers.length && <p>No running development servers found.</p>}
    {state.servers.map((server) => <section key={server.id} className="space-y-3 border-b border-line pb-4 last:border-0"><h3 className="font-semibold">Port {server.port} · {server.status}</h3><p className="break-all text-muted">{server.project} · {server.machine}</p>
      {server.urls.length === 0 && <p>No reachable address is known.</p>}
      {server.urls.map((item) => <div key={item.url} className="space-y-1"><div className="break-all">{item.kind === "lan" ? "LAN" : item.kind === "tailscale" ? "Tailscale" : "Localhost"}: {item.url}</div><div className="flex gap-2">{server.status !== "running" ? <span className="flex min-h-11 items-center text-muted">Not running</span> : item.kind === "localhost" && !local ? <span className="flex min-h-11 items-center text-muted">Only opens on the server’s machine</span> : <a href={item.url} target="_blank" rel="noreferrer" aria-label={`Open ${item.url} in new tab`} className="inline-flex min-h-11 items-center rounded-lg border border-line px-3 hover:bg-hover">Open</a>}<button type="button" aria-label={`Copy ${item.kind} ${item.url}`} className="min-h-11 rounded-lg border border-line px-3 hover:bg-hover" onClick={() => void copyText(item.url).then(() => setCopyMessage("Address copied."), () => setCopyMessage("Could not copy address."))}>Copy</button></div></div>)}
      <h4 className="font-medium">Logs</h4><div role="region" aria-label={`Logs for port ${server.port}`} tabIndex={0} className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-card p-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">{server.logs || "Logs are not available for discovered servers."}</div>
    </section>)}<p role="status">{copyMessage}</p></div></Modal>;
}
