import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowLeft, Check, Hand, Monitor, Pin, PinOff, Plus, Scan, X, ZoomIn } from "lucide-react";
import { Avatar } from "./Avatar";
import { ActivityAvatar } from "./ActivityAvatar";
import { IconButton, Spinner } from "./ui";
import { useT } from "../i18n";
import { botMainThreadKey, botStatus, openDialog, useApp } from "../store";
import { closeBrowser, openBrowser } from "../lib/previewApi";
import { dockComputer, followTab, markComputerOpened, rememberComputerTab, setComputerZoom, useComputerDock } from "../lib/computerDock";
import { threadTarget } from "../lib/t3";
import type { Bot } from "../lib/types";

import { ComputerScreen, useBrowser, useDesktop, type ComputerControl } from "./Computer";
import { computerFitsBesideChat } from "./ComputerDock";
import "./Computer.css";

/** The full-page computer view, backed by T3's browser. On a wide screen it docks beside chat instead. */
export function ComputerOverlay({ slug }: { slug: string }) {
  const bot = useApp(s => s.bots[slug]);
  const selected = useApp(s => s.selected === slug ? s.selectedThreadId : null);
  const threadId = selected ?? (bot && botMainThreadKey(bot));
  const desktop = useDesktop();
  // Decided once, before paint: beside the chat when it has room, full screen otherwise.
  const [docked] = useState(() => !desktop && computerFitsBesideChat(slug));
  useLayoutEffect(() => {
    // A repeat open on desktop resolves to the same dock. Leave its stream and control intact.
    if (docked) { dockComputer(slug); openDialog(null); return; }
    // A full-screen viewer keeps sole ownership even if the window widens.
    useComputerDock.setState({ fullScreen: slug });
    return () => useComputerDock.setState({ fullScreen: null });
  }, [docked, slug]);
  if (docked) return null;
  if (bot && desktop) return <DesktopView bot={bot} url={desktop.url} />;
  if (!bot || !threadId) return null;
  // A changed conversation remounts all local ownership and panel state.
  return <ComputerView key={`${slug}:${threadId}`} bot={bot} threadId={threadId} variant="full" />;
}

/**
 * One browser view for both presentations. "full" is the modal viewer (phones, narrow windows);
 * "dock" sits beside chat and never takes focus, traps it, or forwards a key it wasn't given.
 */
export function ComputerView({ bot, threadId, variant, actions }: { bot: Bot; threadId: string; variant: "full" | "dock"; actions?: ReactNode }) {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const controlButton = useRef<HTMLButtonElement>(null);
  const focusInside = useRef(false);
  const full = variant === "full";
  const { state, refresh } = useBrowser(threadId);
  const zoom = useComputerDock(s => s.zoom);
  const [memory] = useState(() => useComputerDock.getState().tabs[threadId]);
  const [pinnedId, setPinnedId] = useState<string | null>(memory?.pinned ? memory.tabId : null);
  const [followedId, setFollowedId] = useState<string | null>(memory?.tabId ?? null);
  const [heldId, setHeldId] = useState<string | null>(null);
  const followed = useRef<{ tabId: string | null; signatures: ReadonlyMap<string, string> | null }>({ tabId: memory?.tabId ?? null, signatures: null });
  const [controlTarget, setControlTarget] = useState<string | null>(null);
  const [ownership, setOwnership] = useState<ComputerControl | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = useApp(s => botStatus(bot, s));
  const index = state.kind === "loading" ? null : state.index;
  const tabs = index?.tabs.filter(tab => tab.runtime === "server") ?? [];
  const byId = (id: string | null) => id ? tabs.find(tab => tab.tabId === id) : undefined;
  // In control, the view holds its tab; otherwise a pinned tab, else the one the Bot is using.
  const tab = byId(heldId) ?? byId(pinnedId) ?? byId(followedId) ?? tabs.at(-1);
  const pinned = !!tab && tab.tabId === pinnedId;
  const streamKey = tab ? JSON.stringify([threadId, index?.serverEpoch, tab.tabId, tab.profileId]) : null;
  const control = streamKey !== null && controlTarget === streamKey && state.kind === "ready";
  const controlling = control && ownership?.canOperate === true && ownership.controller === "you";
  const close = () => openDialog(null);
  const returnControl = () => { setControlTarget(null); setOwnership(null); setHeldId(null); };
  useEffect(() => { markComputerOpened(bot.slug); }, [bot.slug]);
  useEffect(() => {
    if (!index) return;
    const next = followTab(index.tabs.filter(tab => tab.runtime === "server"), followed.current.signatures, followed.current.tabId);
    followed.current = next;
    setFollowedId(next.tabId);
    if (pinnedId && !index.tabs.some(tab => tab.tabId === pinnedId)) setPinnedId(null);
  }, [index]);
  useEffect(() => { if (tab) rememberComputerTab(threadId, { tabId: tab.tabId, pinned }); }, [threadId, tab?.tabId, pinned]);
  useEffect(() => { setControlTarget(null); setOwnership(null); setHeldId(null); }, [streamKey, state.kind]);
  // The server can transfer control without closing our socket. A disappearing field
  // should return focus to the control button, but never take it from chat.
  useEffect(() => {
    if (controlling || !focusInside.current) return;
    const active = document.activeElement;
    if (!active || active === document.body) controlButton.current?.focus({ preventScroll: true });
  }, [control, controlling]);
  useEffect(() => {
    if (!full) return;
    const previous = document.activeElement;
    const target = root.current;
    const buttons = () => Array.from(target?.querySelectorAll<HTMLElement>('button, input, textarea, select, [tabindex="0"]') ?? []).filter(element => !element.matches(':disabled, [hidden]'));
    buttons()[0]?.focus({ preventScroll: true });
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      // While controlling the page, Tab on the streamed image belongs to it.
      if (document.activeElement?.matches('img[tabindex="0"]') && target?.contains(document.activeElement)) return;
      const list = buttons(), first = list[0], last = list.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && (document.activeElement === first || !target?.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !target?.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", trap);
    return () => { window.removeEventListener("keydown", trap); if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true }); };
  }, [full]);
  useEffect(() => {
    if (!full) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || control) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [control, full]);
  const open = async () => {
    if (pending) return;
    setPending(true); setError(null); returnControl();
    try {
      const opened = await openBrowser(threadId, tab?.profileId ?? undefined);
      setPinnedId(opened.tabId);
      await refresh();
    } catch (error) { setError(error instanceof Error ? error.message : t("computer.openFailed")); }
    finally { setPending(false); }
  };
  const closeTab = async () => {
    if (!tab || pending) return;
    setPending(true); setError(null); returnControl();
    try { await closeBrowser(threadId, tab.tabId); await refresh(); }
    catch (error) { setError(error instanceof Error ? error.message : t("computer.closeTabFailed")); }
    finally { setPending(false); }
  };
  const statusText = controlling ? t("computer.youControl") : control ? ownership?.canOperate === false ? t("computer.readOnly") : ownership?.controller === "another-viewer" ? t("computer.anotherViewer") : t("computer.requesting") : ownership?.controller === "another-viewer" ? t("computer.anotherViewer") : t("computer.watching");
  const detail = tab ? pinned ? t("computer.pinned") : t("computer.following", { name: bot.name }) : null;
  const linked = !!threadTarget(threadId).environmentId;
  const avatar = controlling
    ? <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} size={full ? 28 : 22} state="waiting" />
    : <ActivityAvatar threadId={threadId} status={status} shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} size={full ? 28 : 22} />;
  const button = clsx("inline-flex shrink-0 items-center gap-2 rounded-full border border-white/15 bg-white/10 text-white disabled:opacity-40", full ? "min-h-11 px-4 text-[15px]" : "min-h-9 px-3 text-[13px]");
  const label = full ? t("computer.dialogLabel", { name: bot.name }) : t("computer.panelLabel", { name: bot.name });
  return <div ref={root} role={full ? "dialog" : "region"} aria-modal={full || undefined} aria-label={label}
    data-controlling={controlling || undefined}
    onFocusCapture={() => { focusInside.current = true; }}
    onBlurCapture={event => { if (event.relatedTarget instanceof Node && !root.current?.contains(event.relatedTarget)) focusInside.current = false; }}
    className={clsx("computer-view flex flex-col bg-black text-white", full ? "computer-fullscreen fixed inset-0 z-50" : "min-h-0 flex-1")}
    style={full ? { paddingTop: "env(safe-area-inset-top)", paddingRight: "env(safe-area-inset-right)", paddingBottom: "env(safe-area-inset-bottom)", paddingLeft: "env(safe-area-inset-left)" } : undefined}>
    <header className={clsx("flex shrink-0 items-center", full ? "min-h-20 gap-3 px-4 py-4" : "h-12 gap-2 pr-1.5 pl-3")}>
      {full && <button type="button" aria-label={t("computer.backToChat")} onClick={close} className="grid size-11 shrink-0 place-items-center rounded-full border border-white/15 bg-white/10"><ArrowLeft size={23} /></button>}
      {avatar}
      <span className={clsx("min-w-0 flex-1 truncate", full ? "text-[18px]" : "text-[13.5px]")}>{bot.name}</span>
      {tab && <IconButton aria-label={t("computer.actualSize")} aria-pressed={zoom === "actual"} title={zoom === "actual" ? t("computer.fit") : t("computer.actualSize")} onClick={() => setComputerZoom(zoom === "actual" ? "fit" : "actual")} className="text-white/70">{zoom === "actual" ? <Scan size={16} /> : <ZoomIn size={16} />}</IconButton>}
      {actions}
    </header>
    {tab && <div className={clsx("flex shrink-0 items-center gap-1.5 pb-2 text-[12px] text-white/55", full ? "px-4" : "px-2")}>
      <IconButton aria-label={t("computer.pinTab")} aria-pressed={pinned} title={pinned ? t("computer.followBot", { name: bot.name }) : t("computer.pinTab")} onClick={() => setPinnedId(pinned ? null : tab.tabId)} className={pinned ? "text-white" : "text-white/70"}>{pinned ? <PinOff size={16} /> : <Pin size={16} />}</IconButton>
      <select aria-label={t("computer.tabs")} value={tab.tabId} onChange={event => { returnControl(); setPinnedId(event.target.value); }} className="h-9 min-w-0 flex-1 truncate rounded-full bg-white/10 px-3 text-white outline-none">
        {tabs.map(tab => <option key={tab.tabId} value={tab.tabId}>{tab.title || tab.url || t("computer.newTab")} · {profileName(t, tab.profileId)}</option>)}
      </select>
      <IconButton aria-label={t("computer.openTab")} disabled={pending || state.kind !== "ready"} onClick={() => void open()} className="text-white/70"><Plus size={18} /></IconButton>
      <IconButton aria-label={t("computer.closeTab")} disabled={pending || state.kind !== "ready"} onClick={() => void closeTab()} className="text-white/70"><X size={18} /></IconButton>
    </div>}
    <main className="relative flex min-h-0 flex-1 flex-col">
      {state.kind === "error" && <div role="alert" className="shrink-0 bg-white/10 p-3 text-[13px] text-white/75">{state.message}<button type="button" onClick={() => void refresh()} className="ml-3 underline">{t("computer.retry")}</button></div>}
      {error && <p role="alert" className="shrink-0 p-3 text-[13px] text-white/75">{error}</p>}
      {tab?.status === "Loading" && <div className="computer-loading-bar"><span className="sr-only" role="status">{t("computer.loadingPage")}</span></div>}
      {tab?.error && <p role="status" className="shrink-0 break-words px-4 py-2 text-[13px] text-white/65">{tab.download ? t("computer.downloadStarted", { file: tab.download.fileName }) : t("computer.pageFailed", { error: tab.error })}</p>}
      {state.kind === "loading" ? <div className="grid flex-1 place-items-center"><Spinner size={20} /></div> : tab ? <ComputerScreen key={`${streamKey}:${control}`} threadId={threadId} tabId={tab.tabId} url={tab.url} interactive={control} zoom={zoom} keyboardPanel={full || coarsePointer()} onControl={setOwnership} className="min-h-0 flex-1" /> : <div className="grid flex-1 place-items-center px-6 text-center text-[15px] text-white/60"><div><Monitor size={30} className="mx-auto mb-4 opacity-60" /><p>{state.kind === "error" ? t("computer.unavailable") : t("computer.noTabs")}</p><p className="mx-auto mt-2 max-w-72 text-[13px] leading-5">{index?.tabs.some(tab => tab.runtime !== "server") ? t("computer.desktopBrowserHint") : t("computer.openHint")}</p>{state.kind === "ready" && <button type="button" onClick={() => void open()} disabled={pending} className="mx-auto mt-5 inline-flex min-h-11 items-center gap-2 rounded-full border border-white/15 bg-white/10 px-4 text-white disabled:opacity-40">{pending ? <Spinner size={14} /> : <Plus size={16} />} {pending ? t("computer.opening") : t("computer.openBrowser")}</button>}</div></div>}
    </main>
    <footer className={clsx("flex shrink-0 items-center justify-between gap-3", full ? "min-h-20 px-4 py-4" : "min-h-14 px-3 py-2")}>
      <div className="min-w-0 text-[12px] text-white/50">
        <span role="status" className={clsx("block truncate", controlling && "font-medium text-white")}>{tab ? statusText : t("computer.browser")}</span>
        {tab && <span className="block truncate">{[detail, profileName(t, tab.profileId), linked ? t("computer.linkedEnvironment") : null].filter(Boolean).join(" · ")}</span>}
      </div>
      {/* One button that changes meaning keeps focus where it was across take and hand back. */}
      {tab && <button ref={controlButton} type="button" onClick={() => { if (control) returnControl(); else { setOwnership(null); setHeldId(tab.tabId); setControlTarget(streamKey); } }} disabled={!control && (state.kind !== "ready" || pending)} className={button}>
        {control ? <Check size={16} /> : <Hand size={16} />}{control ? controlling ? t("computer.handBack") : t("computer.cancel") : t("computer.takeControl")}
      </button>}
    </footer>
  </div>;
}

const coarsePointer = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

function profileName(t: ReturnType<typeof useT>, profileId: string | null) {
  return profileId === null ? t("computer.profileUnknown") : profileId === "default" ? t("computer.profileDefault") : profileId === "incognito" ? t("computer.profileIncognito") : t("computer.profileNamed", { profile: profileId });
}

/** The full-page remote desktop. Its own page (noVNC, say) handles watching and control. */
function DesktopView({ bot, url }: { bot: Bot; url: string }) {
  const t = useT();
  const status = useApp(s => botStatus(bot, s));
  const close = () => openDialog(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return <div role="dialog" aria-modal="true" aria-label={t("computer.desktopLabel", { name: bot.name })} className="computer-fullscreen fixed inset-0 z-50 flex flex-col bg-black text-white" style={{ paddingTop: "env(safe-area-inset-top)", paddingRight: "env(safe-area-inset-right)", paddingBottom: "env(safe-area-inset-bottom)", paddingLeft: "env(safe-area-inset-left)" }}>
    <header className="flex min-h-16 shrink-0 items-center gap-3 px-4 py-3">
      <button type="button" aria-label={t("computer.backToChat")} onClick={close} className="grid size-11 shrink-0 place-items-center rounded-full border border-white/15 bg-white/10"><ArrowLeft size={23} /></button>
      <ActivityAvatar threadId={bot.mainThreadId} status={status} shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} size={28} />
      <span className="min-w-0 flex-1 truncate text-[18px]">{bot.name}</span>
      <a href={url} target="_blank" rel="noreferrer" className="shrink-0 rounded-full border border-white/15 bg-white/10 px-4 py-2 text-[13px]">{t("computer.openInNewTab")}</a>
    </header>
    <iframe title={t("computer.desktopLabel", { name: bot.name })} src={url} allow="clipboard-read; clipboard-write; fullscreen" className="min-h-0 w-full flex-1 border-0 bg-black" />
  </div>;
}
