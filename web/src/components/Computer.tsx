import { useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import { Monitor } from "lucide-react";
import { Spinner } from "./ui";
import { botMainThreadKey, openDialog, useApp } from "../store";
import { browserStreamUrl, watchBrowser, type BrowserState } from "../lib/previewApi";
import type { Bot } from "../lib/types";

// The Bot's computer: T3's headless browser on the server, streamed as JPEG frames over
// /api/preview-stream/ws. Watching is read-only; "Take control" forwards mouse and keys.

export function useBrowser(threadId: string | null | undefined) {
  const [result, setResult] = useState<{ target: string; state: BrowserState } | null>(null);
  const refresh = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    if (!threadId) return;
    const watcher = watchBrowser(threadId, state => setResult({ target: threadId, state }));
    refresh.current = watcher.refresh;
    return () => { refresh.current = null; watcher.dispose(); };
  }, [threadId]);
  const state: BrowserState = result && result.target === threadId ? result.state : { kind: "loading" };
  return { state, refresh: () => refresh.current?.() };
}

/** Compatibility entry point for the Details thumbnail. No timers or control claims. */
export function useBotTabs(threadId: string | null | undefined) {
  const { state } = useBrowser(threadId);
  return state.kind === "loading" ? null : state.index?.tabs.filter(tab => tab.runtime === "server") ?? [];
}

const MODIFIERS = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
  (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const BUTTONS = ["left", "middle", "right"] as const;

export type ComputerControl = { canOperate: boolean; controller: "agent" | "you" | "another-viewer" | "unclaimed" };
type Point = { x: number; y: number; scaleX: number; scaleY: number };
type MouseButton = typeof BUTTONS[number];
type Click = { button: MouseButton; pointerType: string; time: number; x: number; y: number; count: number };
type Press = { id: number; touch: boolean; startX: number; startY: number; lastX: number; lastY: number; panning: boolean; point: Point; buttons: number; clicks: Record<MouseButton, number> };
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_SLOP_PX = 4;
const TEXT_LIMIT = 10_000; // ServerBrowser dispatchViewerInput limits each text message in UTF-16 units.
const CONTROL_KEYS = [{ key: "Enter", code: "Enter", keyCode: 13 }, { key: "Backspace", code: "Backspace", keyCode: 8 }, { key: "Tab", code: "Tab", keyCode: 9 }, { key: "Escape", code: "Escape", keyCode: 27 }] as const;

export function ComputerScreen({ threadId, tabId, interactive, url = "", className, onControl }: { threadId: string; tabId: string; interactive: boolean; url?: string; className?: string; onControl?: (control: ComputerControl | null) => void }) {
  const img = useRef<HTMLImageElement>(null);
  const ws = useRef<WebSocket | null>(null);
  const viewport = useRef({ width: 1280, height: 800 });
  const ownership = useRef<ComputerControl | null>(null);
  const press = useRef<Press | null>(null);
  const lastClick = useRef<Click | null>(null);
  const keys = useRef(new Map<string, { key: string; code: string; keyCode: number }>());
  const lastMove = useRef(0);
  const controlCallback = useRef(onControl);
  controlCallback.current = onControl;
  const [control, setControl] = useState<ComputerControl | null>(null);
  const [text, setText] = useState("");
  const [address, setAddress] = useState(url);
  const [addressError, setAddressError] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const textHintId = useId();
  const [state, setState] = useState<"connecting" | "live" | "gone" | "error">("connecting");
  const [failure, setFailure] = useState("Couldn't connect to the browser");
  const [attempt, setAttempt] = useState(0);
  const canInput = interactive && control?.canOperate === true && control.controller === "you";
  useEffect(() => { setAddress(url); setAddressError(null); }, [threadId, tabId, url]);
  const send = (message: Record<string, unknown>) => {
    if (!interactive || !ownership.current?.canOperate || ownership.current.controller !== "you" || ws.current?.readyState !== WebSocket.OPEN) return false;
    try {
      ws.current.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  };
  const queueText = (value: string) => {
    if (!value || value.length > TEXT_LIMIT) return false;
    const queued = send({ type: "text", text: value });
    setTextError(queued ? null : "Text wasn't sent. Take control of the computer and try again.");
    return queued;
  };
  const countClick = (event: React.PointerEvent, button: MouseButton) => {
    const last = lastClick.current;
    const elapsed = last ? event.timeStamp - last.time : -1;
    const count = last && last.button === button && last.pointerType === event.pointerType && elapsed >= 0 && elapsed < MULTI_CLICK_MS && Math.hypot(event.clientX - last.x, event.clientY - last.y) < MULTI_CLICK_SLOP_PX ? last.count + 1 : 1;
    lastClick.current = { button, pointerType: event.pointerType, time: event.timeStamp, x: event.clientX, y: event.clientY, count };
    return count;
  };
  const releasePress = (resetClicks = false) => {
    const held = press.current;
    press.current = null;
    if (!held) return;
    if (resetClicks) lastClick.current = null;
    for (const [bit, button] of [[1, "left"], [2, "right"], [4, "middle"]] as const) {
      if (!(held.buttons & bit)) continue;
      held.buttons &= ~bit;
      send({ type: "mouse", action: "up", x: held.point.x, y: held.point.y, button, buttons: held.buttons, clickCount: held.clicks[button], modifiers: 0 });
    }
  };
  const releaseKeys = () => {
    for (const held of keys.current.values()) send({ type: "key", action: "up", ...held, modifiers: 0 });
    keys.current.clear();
  };

  useEffect(() => {
    setState("connecting"); setControl(null); ownership.current = null; lastClick.current = null;
    controlCallback.current?.(null);
    const socket = new WebSocket(browserStreamUrl(threadId, tabId, interactive));
    socket.binaryType = "blob";
    ws.current = socket;
    let stopped = false;
    let lastUrl: string | null = null;
    let pendingUrl: string | null = null;
    let requested = false;
    socket.onmessage = (ev) => {
      if (stopped) return;
      if (typeof ev.data === "string") {
        try {
          const message: unknown = JSON.parse(ev.data);
          if (!message || typeof message !== "object") return;
          if ("type" in message && message.type === "viewport" && "width" in message && "height" in message && typeof message.width === "number" && typeof message.height === "number" && Number.isFinite(message.width) && Number.isFinite(message.height) && message.width > 0 && message.height > 0) viewport.current = { width: message.width, height: message.height };
          if ("type" in message && message.type === "control" && "canOperate" in message && typeof message.canOperate === "boolean" && "controller" in message && (message.controller === "you" || message.controller === "agent" || message.controller === "another-viewer" || message.controller === "unclaimed")) {
            const next: ComputerControl = { canOperate: message.canOperate, controller: message.controller };
            ownership.current = next; setControl(next); controlCallback.current?.(next);
            if (next.controller !== "you" || !next.canOperate) { press.current = null; keys.current.clear(); lastClick.current = null; }
            if (interactive && next.canOperate && next.controller !== "you" && !requested) {
              requested = true;
              socket.send(JSON.stringify({ type: "takeControl" }));
            }
          }
        } catch { /* Ignore unknown stream metadata. */ }
        return;
      }
      const el = img.current;
      if (!el || !(ev.data instanceof Blob)) return;
      const url = URL.createObjectURL(ev.data);
      if (pendingUrl) URL.revokeObjectURL(pendingUrl);
      pendingUrl = url;
      el.onload = () => {
        if (stopped || pendingUrl !== url) return;
        if (lastUrl) URL.revokeObjectURL(lastUrl);
        lastUrl = url; pendingUrl = null;
        setState("live");
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "ack" }));
      };
      el.src = url;
    };
    socket.onclose = (ev) => {
      if (stopped) return;
      ownership.current = null; setControl(null); controlCallback.current?.(null);
      press.current = null; keys.current.clear(); lastClick.current = null;
      setFailure(ev.code === 4403 ? "This connection cannot watch or control this browser." : ev.code === 4503 ? "The browser host needs setup in T3." : "Couldn't connect to the browser");
      setState(ev.code === 4404 ? "gone" : "error");
    };
    return () => {
      releasePress(true); releaseKeys(); lastClick.current = null;
      if (interactive && ownership.current?.controller === "you" && socket.readyState === WebSocket.OPEN) {
        try { socket.send(JSON.stringify({ type: "releaseControl" })); } catch { /* Disconnect also releases viewer ownership on T3. */ }
      }
      stopped = true; ownership.current = null;
      socket.close();
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      if (pendingUrl) URL.revokeObjectURL(pendingUrl);
    };
  }, [threadId, tabId, interactive, attempt]);

  // The image element fills the viewer; object-contain centers the actual JPEG inside it.
  // JPEG dimensions may differ from the page's CSS viewport, so use each independently.
  const point = (clientX: number, clientY: number): Point | null => {
    const el = img.current;
    if (!el || !el.naturalWidth || !el.naturalHeight) return null;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(rect.width / el.naturalWidth, rect.height / el.naturalHeight);
    const width = el.naturalWidth * ratio, height = el.naturalHeight * ratio;
    if (width <= 0 || height <= 0) return null;
    const x = clientX - rect.left - (rect.width - width) / 2;
    const y = clientY - rect.top - (rect.height - height) / 2;
    if (x < 0 || y < 0 || x >= width || y >= height) return null;
    return { x: Math.min(viewport.current.width - 1, Math.round(x / width * viewport.current.width)), y: Math.min(viewport.current.height - 1, Math.round(y / height * viewport.current.height)), scaleX: viewport.current.width / width, scaleY: viewport.current.height / height };
  };
  const mouse = (action: "down" | "up" | "move", at: Point, button: string, buttons: number, modifiers: number, clickCount = 1) => send({ type: "mouse", action, x: at.x, y: at.y, button, buttons, clickCount, modifiers });
  const pointerDown = (event: React.PointerEvent<HTMLImageElement>) => {
    if (!canInput || !event.isPrimary || press.current) return;
    const at = point(event.clientX, event.clientY);
    if (!at) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const touch = event.pointerType === "touch";
    const button = BUTTONS[event.button] ?? "left";
    const clicks = { left: 1, middle: 1, right: 1 };
    if (!touch) clicks[button] = countClick(event, button);
    press.current = { id: event.pointerId, touch, startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY, panning: false, point: at, buttons: touch ? 0 : event.buttons & 7, clicks };
    if (!touch) {
      event.currentTarget.focus({ preventScroll: true });
      mouse("down", at, button, event.buttons & 7, MODIFIERS(event), clicks[button]);
    }
  };
  const pointerMove = (event: React.PointerEvent<HTMLImageElement>) => {
    if (!canInput || !event.isPrimary) return;
    const held = press.current;
    if (held && held.id !== event.pointerId) return;
    const at = point(event.clientX, event.clientY);
    if (held && Math.hypot(event.clientX - held.startX, event.clientY - held.startY) >= MULTI_CLICK_SLOP_PX) {
      lastClick.current = null;
      if (!held.touch) held.panning = true;
    }
    if (held?.touch) {
      event.preventDefault();
      if (!held.panning && Math.hypot(event.clientX - held.startX, event.clientY - held.startY) < 6) return;
      held.panning = true;
      if (at) send({ type: "wheel", x: at.x, y: at.y, deltaX: (held.lastX - event.clientX) * at.scaleX, deltaY: (held.lastY - event.clientY) * at.scaleY, modifiers: 0 });
      held.lastX = event.clientX; held.lastY = event.clientY;
      return;
    }
    if (!at || event.pointerType === "touch") return;
    const now = performance.now();
    if (!held && now - lastMove.current < 40) return;
    lastMove.current = now;
    if (held) {
      const changed = held.buttons ^ (event.buttons & 7);
      for (const [bit, button] of [[1, "left"], [2, "right"], [4, "middle"]] as const) {
        if (!(changed & bit)) continue;
        held.buttons ^= bit;
        if (held.buttons & bit) held.clicks[button] = countClick(event, button);
        mouse(held.buttons & bit ? "down" : "up", at, button, held.buttons, MODIFIERS(event), held.clicks[button]);
      }
      held.point = at;
    }
    mouse("move", at, "none", held?.buttons ?? 0, MODIFIERS(event), 0);
  };
  const pointerEnd = (event: React.PointerEvent<HTMLImageElement>) => {
    const held = press.current;
    if (!held || held.id !== event.pointerId) return;
    const at = point(event.clientX, event.clientY);
    if (!held.touch) { if (at) held.point = at; releasePress(event.type !== "pointerup" || !at || held.panning); }
    else {
      press.current = null;
      if (event.type !== "pointerup" || held.panning || !at) { lastClick.current = null; return; }
      const clickCount = countClick(event, "left");
      mouse("move", at, "none", 0, 0, 0); mouse("down", at, "left", 1, 0, clickCount); mouse("up", at, "left", 0, 0, clickCount);
    }
  };
  const key = (action: "down" | "up") => (event: React.KeyboardEvent) => {
    if (!canInput) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "v") return;
    event.preventDefault();
    const held = { key: event.key, code: event.code, keyCode: event.keyCode };
    if (action === "down") keys.current.set(event.code, held); else keys.current.delete(event.code);
    const printable = event.key.length === 1 && !event.ctrlKey && !event.metaKey;
    send({ type: "key", action, ...held, ...(printable && action === "down" ? { text: event.key } : {}), modifiers: MODIFIERS(event) });
  };
  useEffect(() => {
    const el = img.current;
    if (!el) return;
    const wheel = (event: WheelEvent) => {
      if (!canInput) return;
      const at = point(event.clientX, event.clientY);
      if (!at) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.current.height : 1;
      send({ type: "wheel", x: at.x, y: at.y, deltaX: event.deltaX * unit, deltaY: event.deltaY * unit, modifiers: MODIFIERS(event) });
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  });

  return (
    <div className={clsx("relative flex flex-col overflow-hidden bg-black", className)}>
      {canInput && <form className="flex shrink-0 gap-2 px-3 pb-2" onSubmit={event => {
        event.preventDefault();
        try {
          const next = new URL(address.includes(":") ? address.trim() : `https://${address.trim()}`);
          if (!["http:", "https:"].includes(next.protocol) || next.href.length > 2048 || next.username || next.password) throw new Error("Enter a web address using http or https.");
          setAddressError(send({ type: "navigate", url: next.href }) ? null : "Take control before opening an address.");
        } catch { setAddressError("Enter a web address using http or https."); }
      }}>
        <input aria-label="Browser address" aria-invalid={addressError ? true : undefined} type="text" inputMode="url" autoComplete="off" value={address} onChange={event => setAddress(event.target.value)} placeholder="Enter a web address" className="h-10 min-w-0 flex-1 rounded-full bg-white/10 px-4 text-base text-white outline-none focus:ring-1 focus:ring-white/50" />
        <button type="submit" className="min-h-10 rounded-full bg-white/10 px-4 text-[13px] text-white">Go</button>
      </form>}
      {addressError && <p role="alert" className="shrink-0 px-4 pb-2 text-[13px] text-white/70">{addressError}</p>}
      <div className="relative min-h-0 flex-1">
        <img ref={img} alt="Bot's screen" draggable={false} tabIndex={canInput ? 0 : -1}
          onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerEnd} onPointerCancel={pointerEnd} onLostPointerCapture={() => releasePress(true)}
          onBlur={() => { releasePress(true); releaseKeys(); lastClick.current = null; }}
          onContextMenu={event => canInput && event.preventDefault()} onKeyDown={key("down")} onKeyUp={key("up")}
          onPaste={event => { if (!canInput) return; event.preventDefault(); const value = event.clipboardData.getData("text"); if (value && !queueText(value)) setText(draft => draft + value); }}
          style={{ touchAction: canInput ? "none" : "auto" }}
          className={clsx("block h-full w-full object-contain outline-none select-none", canInput && "cursor-default", state !== "live" && "opacity-0")} />
        {state !== "live" && <div role="status" className="absolute inset-0 grid place-items-center text-center text-[13px] text-white/70"><div>{state === "connecting" ? <Spinner size={18} /> : state === "gone" ? "This page was closed" : failure}{state === "error" && <button type="button" className="mx-auto mt-4 block rounded-full bg-white/10 px-4 py-2" onClick={() => setAttempt(value => value + 1)}>Reconnect browser</button>}</div></div>}
      </div>
      {interactive && (canInput || text.length > 0 || textError) && <div className="shrink-0 space-y-2 border-t border-white/15 bg-black p-2 text-[13px]">
        <form className="flex items-start gap-2" onSubmit={event => { event.preventDefault(); if (queueText(text)) setText(""); }}>
          <textarea aria-label="Type on computer" aria-describedby={textHintId} aria-invalid={text.length > TEXT_LIMIT || undefined} placeholder="Tap a field above, then type here" value={text} onChange={event => { setText(event.target.value); setTextError(null); }} rows={2} autoComplete="off" className="min-w-0 flex-1 rounded-lg bg-white/10 px-3 py-2 text-base text-white outline-none focus:ring-1 focus:ring-white/50" />
          <button type="submit" disabled={!canInput || !text || text.length > TEXT_LIMIT} className="rounded-lg bg-white px-3 py-2 text-black disabled:opacity-40">Send</button>
        </form>
        <p id={textHintId} role={text.length > TEXT_LIMIT || textError ? "alert" : undefined} className="text-white/70">{text.length > TEXT_LIMIT ? `${text.length.toLocaleString()} / ${TEXT_LIMIT.toLocaleString()} characters. Shorten the text before sending. Your text is kept here.` : textError ?? (!canInput ? "Take control to send this text." : `${text.length.toLocaleString()} / ${TEXT_LIMIT.toLocaleString()} characters`)}</p>
        <div className="flex gap-2 overflow-x-auto">{CONTROL_KEYS.map(command => <button key={command.key} type="button" disabled={!canInput} className="min-h-9 rounded-lg bg-white/10 px-3 disabled:opacity-40" onClick={() => { send({ type: "key", action: "down", ...command, modifiers: 0 }); send({ type: "key", action: "up", ...command, modifiers: 0 }); }}>{command.key}</button>)}</div>
      </div>}
    </div>
  );
}

/** Settings → Computer → Remote desktop, when one replaces T3's browser. */
export const useDesktop = () => useApp((s) => s.settings?.desktop ?? null);

/** Stands in for a live thumbnail of the remote desktop, so a Details page doesn't hold a VNC session open. */
export function DesktopCard({ bot }: { bot: Bot }) {
  return <button type="button" onClick={() => openDialog({ kind: "computer", slug: bot.slug })} className="grid aspect-[16/10] w-full place-items-center overflow-hidden rounded-2xl border border-line bg-card p-4 text-center text-[13px] text-muted" aria-label={`Open ${bot.name}’s remote desktop`}>
    <div><Monitor size={22} className="mx-auto mb-2 opacity-60" />Remote desktop</div>
  </button>;
}

/** Shared thumbnail for Details; mounting it is always read-only. */
export function ComputerThumbnail({ bot }: { bot: Bot }) {
  const desktop = useDesktop();
  return desktop ? <DesktopCard bot={bot} /> : <BrowserThumbnail bot={bot} />;
}

function BrowserThumbnail({ bot }: { bot: Bot }) {
  const threadId = botMainThreadKey(bot);
  const { state } = useBrowser(threadId);
  const tab = state.kind === "loading" ? null : state.index?.tabs.findLast(tab => tab.runtime === "server");
  return <button type="button" onClick={() => openDialog({ kind: "computer", slug: bot.slug })} className="block w-full overflow-hidden rounded-2xl border border-line bg-card text-left" aria-label={`Open ${bot.name}’s browser`}>
    {tab && threadId ? <ComputerScreen threadId={threadId} tabId={tab.tabId} interactive={false} className="pointer-events-none aspect-[16/10] w-full" /> : <div className="grid aspect-[16/10] place-items-center p-4 text-center text-[13px] text-muted"><div><Monitor size={22} className="mx-auto mb-2 opacity-60" />{state.kind === "loading" ? "Checking browser…" : state.kind === "error" ? "Browser unavailable" : "No browser tabs open"}</div></div>}
  </button>;
}
