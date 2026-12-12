import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, Hand, Monitor, Plus, X } from "lucide-react";
import { Avatar } from "./Avatar";
import { ActivityAvatar } from "./ActivityAvatar";
import { IconButton, Spinner } from "./ui";
import { botMainThreadKey, botStatus, openDialog, useApp } from "../store";
import { closeBrowser, openBrowser, profileLabel } from "../lib/previewApi";
import { threadTarget } from "../lib/t3";
import type { Bot } from "../lib/types";

import { ComputerScreen, useBrowser, useDesktop, type ComputerControl } from "./Computer";

/** The full-page computer view, backed by T3's browser. */
export function ComputerOverlay({ slug }: { slug: string }) {
  const bot = useApp(s => s.bots[slug]);
  const selected = useApp(s => s.selected === slug ? s.selectedThreadId : null);
  const threadId = selected ?? (bot && botMainThreadKey(bot));
  const desktop = useDesktop();
  if (bot && desktop) return <DesktopView bot={bot} url={desktop.url} />;
  if (!bot || !threadId) return null;
  // A changed conversation remounts all local ownership and panel state.
  return <ComputerView key={`${slug}:${threadId}`} bot={bot} threadId={threadId} />;
}

function ComputerView({ bot, threadId }: { bot: Bot; threadId: string }) {
  const root = useRef<HTMLDivElement>(null);
  const { state, refresh } = useBrowser(threadId);
  const [tabId, setTabId] = useState<string | null>(null);
  const [controlTarget, setControlTarget] = useState<string | null>(null);
  const [ownership, setOwnership] = useState<ComputerControl | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = useApp(s => botStatus(bot, s));
  const index = state.kind === "loading" ? null : state.index;
  const tabs = index?.tabs.filter(tab => tab.runtime === "server") ?? [];
  const tab = tabs.find(tab => tab.tabId === tabId) ?? tabs.at(-1);
  const streamKey = tab ? JSON.stringify([threadId, index?.serverEpoch, tab.tabId, tab.profileId]) : null;
  const control = streamKey !== null && controlTarget === streamKey && state.kind === "ready";
  const controlling = control && ownership?.canOperate && ownership.controller === "you";
  const close = () => openDialog(null);
  const returnControl = () => { setControlTarget(null); setOwnership(null); };
  useEffect(() => { setControlTarget(null); setOwnership(null); }, [streamKey, state.kind]);
  useEffect(() => {
    const previous = document.activeElement;
    const target = root.current;
    const buttons = () => Array.from(target?.querySelectorAll<HTMLElement>('button, input, textarea, select, [tabindex="0"]') ?? []).filter(element => !element.matches(':disabled, [hidden]'));
    buttons()[0]?.focus({ preventScroll: true });
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      // While controlling the page, Tab on the streamed image belongs to it.
      if (control && document.activeElement?.tagName === "IMG") return;
      const list = buttons(), first = list[0], last = list.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && (document.activeElement === first || !target?.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !target?.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", trap);
    return () => { window.removeEventListener("keydown", trap); if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true }); };
  }, [control]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || control) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [control]);
  const open = async () => {
    if (pending) return;
    setPending(true); setError(null); returnControl();
    try {
      const opened = await openBrowser(threadId, tab?.profileId ?? undefined);
      setTabId(opened.tabId);
      await refresh();
    } catch (error) { setError(error instanceof Error ? error.message : "Couldn’t open the browser"); }
    finally { setPending(false); }
  };
  const closeTab = async () => {
    if (!tab || pending) return;
    setPending(true); setError(null); returnControl();
    try { await closeBrowser(threadId, tab.tabId); await refresh(); }
    catch (error) { setError(error instanceof Error ? error.message : "Couldn’t close the tab"); }
    finally { setPending(false); }
  };
  const statusText = controlling ? "You're in control" : control ? ownership?.canOperate === false ? "Read-only" : ownership?.controller === "another-viewer" ? "Another viewer has control" : "Requesting control…" : "Watching";
  return <div ref={root} role="dialog" aria-modal="true" aria-label={`${bot.name}’s computer`} className="fixed inset-0 z-50 flex flex-col bg-black text-white" style={{ paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
    <header className="flex min-h-20 shrink-0 items-center gap-3 px-4 py-4">
      <button type="button" aria-label="Back to conversation" onClick={close} className="grid size-11 shrink-0 place-items-center rounded-full border border-white/15 bg-white/10"><ArrowLeft size={23} /></button>
      {controlling ? <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} size={28} state="waiting" /> : <ActivityAvatar threadId={threadId} status={status} shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} size={28} />}
      <span className="min-w-0 flex-1 truncate text-[18px]">{bot.name}</span>
    </header>
    {tab && <div className="flex shrink-0 items-center gap-2 px-4 pb-2 text-[12px] text-white/55">
      <select aria-label="Browser tabs" value={tab.tabId} onChange={event => { returnControl(); setTabId(event.target.value); }} className="h-9 min-w-0 flex-1 truncate rounded-full bg-white/10 px-3 text-white outline-none">
        {tabs.map(tab => <option key={tab.tabId} value={tab.tabId}>{tab.title || tab.url || "New tab"} · {profileLabel(tab.profileId)}</option>)}
      </select>
      <IconButton aria-label="Open browser tab" disabled={pending || state.kind !== "ready"} onClick={() => void open()} className="text-white/70"><Plus size={18} /></IconButton>
      <IconButton aria-label="Close browser tab" disabled={pending || state.kind !== "ready"} onClick={() => void closeTab()} className="text-white/70"><X size={18} /></IconButton>
    </div>}
    <main className="relative flex min-h-0 flex-1 flex-col">
      {state.kind === "error" && <div role="alert" className="shrink-0 bg-white/10 p-3 text-[13px] text-white/75">{state.message}<button type="button" onClick={() => void refresh()} className="ml-3 underline">Retry</button></div>}
      {error && <p role="alert" className="shrink-0 p-3 text-[13px] text-white/75">{error}</p>}
      {tab?.status === "Loading" && <p role="status" className="shrink-0 px-4 py-2 text-[13px] text-white/65">Loading page…</p>}
      {tab?.error && <p role="status" className="shrink-0 break-words px-4 py-2 text-[13px] text-white/65">{tab.download ? `Download started: ${tab.download.fileName}. Downloads can be opened in T3.` : `Page failed to load: ${tab.error}`}</p>}
      {state.kind === "loading" ? <div className="grid flex-1 place-items-center"><Spinner size={20} /></div> : tab ? <ComputerScreen key={`${streamKey}:${control}`} threadId={threadId} tabId={tab.tabId} url={tab.url} interactive={control} onControl={setOwnership} className="min-h-0 flex-1" /> : <div className="grid flex-1 place-items-center px-6 text-center text-[15px] text-white/60"><div><Monitor size={30} className="mx-auto mb-4 opacity-60" /><p>{state.kind === "error" ? "Browser unavailable" : "No browser tabs open"}</p><p className="mx-auto mt-2 max-w-72 text-[13px] leading-5">{index?.tabs.some(tab => tab.runtime !== "server") ? "This Bot has a desktop browser. Watch it in its owning T3 app, or open a server browser here." : "Open a browser for this Bot to watch a page or take control."}</p>{state.kind === "ready" && <button type="button" onClick={() => void open()} disabled={pending} className="mx-auto mt-5 inline-flex min-h-11 items-center gap-2 rounded-full border border-white/15 bg-white/10 px-4 text-white disabled:opacity-40">{pending ? <Spinner size={14} /> : <Plus size={16} />} {pending ? "Opening browser…" : "Open browser"}</button>}</div></div>}
    </main>
    <footer className="flex min-h-20 shrink-0 items-center justify-between gap-3 px-4 py-4">
      <div className="min-w-0 text-[12px] text-white/50"><span role="status">{tab ? statusText : "Browser"}</span>{tab && <span className="block truncate">{profileLabel(tab.profileId)}</span>}{threadTarget(threadId).environmentId && <span className="block">Linked environment</span>}</div>
      {tab ? control ? <button type="button" onClick={returnControl} className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-full border border-white/15 bg-white/10 px-4 text-[15px] text-white"><Check size={16} />{controlling ? "I'm done" : "Cancel"}</button> : <button type="button" onClick={() => { setOwnership(null); setControlTarget(streamKey); }} disabled={state.kind !== "ready" || pending} className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-full border border-white/15 bg-white/10 px-4 text-[15px] text-white disabled:opacity-40"><Hand size={16} />Take control</button> : null}
    </footer>
  </div>;
}

/** The full-page remote desktop. Its own page (noVNC, say) handles watching and control. */
function DesktopView({ bot, url }: { bot: Bot; url: string }) {
  const status = useApp(s => botStatus(bot, s));
  const close = () => openDialog(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return <div role="dialog" aria-modal="true" aria-label={`${bot.name}’s remote desktop`} className="fixed inset-0 z-50 flex flex-col bg-black text-white" style={{ paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
    <header className="flex min-h-16 shrink-0 items-center gap-3 px-4 py-3">
      <button type="button" aria-label="Back to conversation" onClick={close} className="grid size-11 shrink-0 place-items-center rounded-full border border-white/15 bg-white/10"><ArrowLeft size={23} /></button>
      <ActivityAvatar threadId={bot.mainThreadId} status={status} shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} size={28} />
      <span className="min-w-0 flex-1 truncate text-[18px]">{bot.name}</span>
      <a href={url} target="_blank" rel="noreferrer" className="shrink-0 rounded-full border border-white/15 bg-white/10 px-4 py-2 text-[13px]">Open in new tab</a>
    </header>
    <iframe title={`${bot.name}’s remote desktop`} src={url} allow="clipboard-read; clipboard-write; fullscreen" className="min-h-0 w-full flex-1 border-0 bg-black" />
  </div>;
}
