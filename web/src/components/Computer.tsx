import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import { ArrowLeft, ArrowRight, Monitor, RotateCw } from "lucide-react";
import { Spinner } from "./ui";
import { useT } from "../i18n";
import { botMainThreadKey, useApp } from "../store";
import { browserStreamUrl, watchBrowser, type BrowserState } from "../lib/previewApi";
import { frameCapFor, useComputerDock, type ComputerZoom } from "../lib/computerDock";
import { MOBILE_LAYOUT_QUERY } from "../lib/layout";
import type { Bot } from "../lib/types";

// The Bot's computer: T3's headless browser on the server, streamed as JPEG frames over
// /api/preview-stream/ws. Watching is read-only; "Take control" forwards mouse and keys.
// Besides input, the stream takes T3's own viewer messages: ack, pause/resume, and frameCap
// once T3 says frameCapSupported. Back, forward and reload are viewer input like navigate,
// so T3 only acts on them from the viewer in control.

const subscribeVisibility = (listener: () => void) => { document.addEventListener("visibilitychange", listener); return () => document.removeEventListener("visibilitychange", listener); };
/** Whether this browser tab is showing: a hidden page streams nothing. */
export const usePageVisible = () => useSyncExternalStore(subscribeVisibility, () => document.visibilityState !== "hidden", () => true);
const RETRY_MAX_MS = 10_000;
const CAP_SHRINK = 0.75; // Ask for smaller frames only once the screen is clearly smaller, so a drag doesn't thrash.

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

export function ComputerScreen({ threadId, tabId, interactive, url = "", className, zoom = "fit", keyboardPanel = true, onControl }: { threadId: string; tabId: string; interactive: boolean; url?: string; className?: string; zoom?: ComputerZoom; /** The on-screen text entry for touch keyboards; it still appears to keep text a paste couldn't send. */ keyboardPanel?: boolean; onControl?: (control: ComputerControl | null) => void }) {
  const t = useT();
  const img = useRef<HTMLImageElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const ws = useRef<WebSocket | null>(null);
  const viewport = useRef({ width: 1280, height: 800 });
  const ownership = useRef<ComputerControl | null>(null);
  const press = useRef<Press | null>(null);
  const lastClick = useRef<Click | null>(null);
  const keys = useRef(new Map<string, { key: string; code: string; keyCode: number }>());
  const lastMove = useRef(0);
  const retries = useRef(0);
  const frameCap = useRef<{ supported: boolean; sent: { maxWidth: number; maxHeight: number } | null }>({ supported: false, sent: null });
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const controlCallback = useRef(onControl);
  controlCallback.current = onControl;
  const visible = usePageVisible();
  // Watching stops while the page is hidden; control keeps its connection and only pauses frames.
  const suspended = !interactive && !visible;
  const [control, setControl] = useState<ComputerControl | null>(null);
  const [text, setText] = useState("");
  const [address, setAddress] = useState(url);
  const [addressError, setAddressError] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const textHintId = useId();
  const [state, setState] = useState<"connecting" | "live" | "reconnecting" | "gone" | "error">("connecting");
  const [hasFrame, setHasFrame] = useState(false);
  const [page, setPage] = useState(viewport.current);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const canInput = interactive && control?.canOperate === true && control.controller === "you";
  useEffect(() => { setAddress(url); setAddressError(null); }, [threadId, tabId, url]);
  const stream = (message: Record<string, unknown>) => {
    if (ws.current?.readyState !== WebSocket.OPEN) return false;
    try { ws.current.send(JSON.stringify(message)); return true; } catch { return false; }
  };
  const send = (message: Record<string, unknown>) => {
    if (!interactive || !ownership.current?.canOperate || ownership.current.controller !== "you") return false;
    return stream(message);
  };
  // Sharp at any panel size: ask for frames as large as the screen shows them, in device pixels.
  const updateFrameCap = () => {
    const el = box.current;
    if (!frameCap.current.supported || !el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    const next = frameCapFor(rect, viewport.current, zoomRef.current, window.devicePixelRatio || 1);
    const sent = frameCap.current.sent;
    const grow = !sent || next.maxWidth > sent.maxWidth || next.maxHeight > sent.maxHeight;
    const shrink = sent && (next.maxWidth <= sent.maxWidth * CAP_SHRINK || next.maxHeight <= sent.maxHeight * CAP_SHRINK);
    if ((grow || shrink) && stream({ type: "frameCap", ...next })) frameCap.current.sent = next;
  };
  const queueText = (value: string) => {
    if (!value || value.length > TEXT_LIMIT) return false;
    const queued = send({ type: "text", text: value });
    setTextError(queued ? null : t("computer.textNotSent"));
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

  const shown = useRef<string | null>(null);
  const target = useRef("");
  useEffect(() => () => { if (shown.current) URL.revokeObjectURL(shown.current); shown.current = null; }, []);
  useEffect(() => {
    setControl(null); ownership.current = null; lastClick.current = null;
    controlCallback.current?.(null);
    // A reconnect keeps the last frame on screen, dimmed; another tab or mode starts blank.
    const streamTarget = `${threadId}\n${tabId}\n${interactive}`;
    if (target.current !== streamTarget) { target.current = streamTarget; retries.current = 0; setHasFrame(false); }
    if (suspended) return;
    setState(current => current === "reconnecting" ? current : "connecting");
    frameCap.current = { supported: false, sent: null };
    const socket = new WebSocket(browserStreamUrl(threadId, tabId, interactive));
    socket.binaryType = "blob";
    ws.current = socket;
    let stopped = false, opened = false, requested = false;
    let pendingUrl: string | null = null;
    let unavailable: string | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const online = () => setAttempt(value => value + 1);
    socket.onopen = () => { opened = true; };
    socket.onmessage = (ev) => {
      if (stopped) return;
      if (typeof ev.data === "string") {
        try {
          const message: unknown = JSON.parse(ev.data);
          if (!message || typeof message !== "object" || !("type" in message)) return;
          if (message.type === "frameCapSupported") { frameCap.current = { supported: true, sent: null }; updateFrameCap(); }
          if (message.type === "unavailable" && "message" in message && typeof message.message === "string") unavailable = message.message;
          if (message.type === "viewport" && "width" in message && "height" in message && typeof message.width === "number" && typeof message.height === "number" && Number.isFinite(message.width) && Number.isFinite(message.height) && message.width > 0 && message.height > 0) {
            const next = { width: message.width, height: message.height };
            viewport.current = next;
            setPage(current => current.width === next.width && current.height === next.height ? current : next);
            updateFrameCap();
          }
          if (message.type === "control" && "canOperate" in message && typeof message.canOperate === "boolean" && "controller" in message && (message.controller === "you" || message.controller === "agent" || message.controller === "another-viewer" || message.controller === "unclaimed")) {
            const next: ComputerControl = { canOperate: message.canOperate, controller: message.controller };
            ownership.current = next; setControl(next); controlCallback.current?.(next);
            if (next.controller !== "you" || !next.canOperate) { press.current = null; keys.current.clear(); lastClick.current = null; }
            // T3 may grant control in its first frame. That satisfies the request too.
            if (interactive && next.canOperate && !requested) {
              requested = true;
              if (next.controller !== "you") socket.send(JSON.stringify({ type: "takeControl" }));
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
        if (shown.current) URL.revokeObjectURL(shown.current);
        shown.current = url; pendingUrl = null; retries.current = 0;
        setState("live"); setHasFrame(true);
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "ack" }));
      };
      el.src = url;
    };
    socket.onclose = (ev) => {
      if (stopped) return;
      ownership.current = null; setControl(null); controlCallback.current?.(null);
      press.current = null; keys.current.clear(); lastClick.current = null;
      const denied = ev.code === 4403 || ev.code === 4401 || ev.code === 1008;
      if (ev.code === 4404) { setState("gone"); return; }
      // The feed stopped after it was working: keep watching through it, as T3's own viewer does.
      // Control never comes back by itself; taking it again stays the person's choice.
      if (!interactive && (opened || ev.code === 1012) && !denied && ev.code !== 4503 && ev.code !== 4500) {
        setState("reconnecting");
        if (typeof navigator !== "undefined" && navigator.onLine === false) { window.addEventListener("online", online, { once: true }); return; }
        retry = setTimeout(online, Math.min(500 * 2 ** retries.current++, RETRY_MAX_MS));
        return;
      }
      setFailure(denied ? t("computer.denied") : ev.code === 4503 ? t("computer.hostSetup") : ev.code === 4500 && unavailable ? unavailable : null);
      setState("error");
    };
    return () => {
      releasePress(true); releaseKeys(); lastClick.current = null;
      if (interactive && ownership.current?.controller === "you" && socket.readyState === WebSocket.OPEN) {
        try { socket.send(JSON.stringify({ type: "releaseControl" })); } catch { /* Disconnect also releases viewer ownership on T3. */ }
      }
      stopped = true; ownership.current = null;
      if (retry) clearTimeout(retry);
      window.removeEventListener("online", online);
      socket.close();
      if (ws.current === socket) ws.current = null;
      if (pendingUrl) URL.revokeObjectURL(pendingUrl);
    };
  }, [threadId, tabId, interactive, attempt, suspended]);
  // Control keeps its connection while the page is hidden; T3 just stops sending frames.
  const wasVisible = useRef(visible);
  useEffect(() => {
    if (wasVisible.current === visible) return;
    wasVisible.current = visible;
    if (interactive) stream({ type: visible ? "resume" : "pause" });
  }, [visible, interactive]);
  useEffect(() => {
    updateFrameCap();
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const observer = new ResizeObserver(() => { if (timer) clearTimeout(timer); timer = setTimeout(updateFrameCap, 120); });
    observer.observe(el);
    return () => { observer.disconnect(); if (timer) clearTimeout(timer); };
  }, [zoom]);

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

  const actual = zoom === "actual";
  const count = { count: text.length.toLocaleString(), limit: TEXT_LIMIT.toLocaleString() };
  const navButton = "grid size-10 shrink-0 place-items-center rounded-full bg-white/10 text-white disabled:opacity-40";
  return (
    <div className={clsx("computer-screen relative flex flex-col overflow-hidden bg-black", className)}>
      {canInput && <form className="flex shrink-0 gap-2 px-3 pb-2" onSubmit={event => {
        event.preventDefault();
        try {
          const next = new URL(address.includes(":") ? address.trim() : `https://${address.trim()}`);
          if (!["http:", "https:"].includes(next.protocol) || next.href.length > 2048 || next.username || next.password) throw new Error("Invalid address");
          setAddressError(send({ type: "navigate", url: next.href }) ? null : t("computer.addressNeedsControl"));
        } catch { setAddressError(t("computer.addressInvalid")); }
      }}>
        <button type="button" aria-label={t("computer.back")} title={t("computer.back")} className={navButton} onClick={() => send({ type: "history", delta: -1 })}><ArrowLeft size={17} /></button>
        <button type="button" aria-label={t("computer.forward")} title={t("computer.forward")} className={clsx(navButton, "max-sm:hidden")} onClick={() => send({ type: "history", delta: 1 })}><ArrowRight size={17} /></button>
        <button type="button" aria-label={t("computer.reload")} title={t("computer.reload")} className={navButton} onClick={() => send({ type: "reload" })}><RotateCw size={16} /></button>
        <input aria-label={t("computer.address")} aria-invalid={addressError ? true : undefined} type="text" inputMode="url" autoComplete="off" value={address} onChange={event => setAddress(event.target.value)} placeholder={t("computer.addressPlaceholder")} className="h-10 min-w-0 flex-1 rounded-full bg-white/10 px-4 text-base text-white outline-none focus:ring-1 focus:ring-white/50" />
        <button type="submit" className="min-h-10 rounded-full bg-white/10 px-4 text-[13px] text-white">{t("computer.go")}</button>
      </form>}
      {addressError && <p role="alert" className="shrink-0 px-4 pb-2 text-[13px] text-white/70">{addressError}</p>}
      <div ref={box} className={clsx("relative min-h-0 flex-1", actual && "overflow-auto overscroll-contain")}>
        <img ref={img} alt={t("computer.screenAlt")} draggable={false} tabIndex={canInput ? 0 : -1}
          onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerEnd} onPointerCancel={pointerEnd} onLostPointerCapture={() => releasePress(true)}
          onBlur={() => { releasePress(true); releaseKeys(); lastClick.current = null; }}
          onContextMenu={event => canInput && event.preventDefault()} onKeyDown={key("down")} onKeyUp={key("up")}
          onPaste={event => { if (!canInput) return; event.preventDefault(); const value = event.clipboardData.getData("text"); if (value && !queueText(value)) setText(draft => draft + value); }}
          style={{ touchAction: canInput ? "none" : "auto", ...(actual ? { width: page.width, height: page.height, maxWidth: "none" } : {}) }}
          className={clsx("block outline-none select-none transition-opacity", actual ? "mx-auto object-contain" : "h-full w-full object-contain", canInput && "cursor-default", !hasFrame ? "opacity-0" : state !== "live" && "opacity-40")} />
        {state === "reconnecting" && <div role="status" className="pointer-events-none absolute inset-x-0 top-3 flex justify-center"><span className="inline-flex items-center gap-2 rounded-full bg-black/75 px-3 py-1.5 text-[12px] text-white/85"><Spinner size={12} />{t("computer.reconnecting")}</span></div>}
        {state !== "live" && state !== "reconnecting" && !(state === "connecting" && hasFrame) && <div role="status" className="absolute inset-0 grid place-items-center text-center text-[13px] text-white/70"><div>{state === "connecting" ? <Spinner size={18} /> : state === "gone" ? t("computer.pageClosed") : failure ?? t("computer.connectFailed")}{state === "error" && <button type="button" className="mx-auto mt-4 block rounded-full bg-white/10 px-4 py-2" onClick={() => setAttempt(value => value + 1)}>{t("computer.reconnect")}</button>}</div></div>}
      </div>
      {interactive && ((keyboardPanel && canInput) || text.length > 0 || textError) && <div className="shrink-0 space-y-2 border-t border-white/15 bg-black p-2 text-[13px]">
        <form className="flex items-start gap-2" onSubmit={event => { event.preventDefault(); if (queueText(text)) setText(""); }}>
          <textarea aria-label={t("computer.typeLabel")} aria-describedby={textHintId} aria-invalid={text.length > TEXT_LIMIT || undefined} placeholder={t("computer.typePlaceholder")} value={text} onChange={event => { setText(event.target.value); setTextError(null); }} rows={2} autoComplete="off" className="min-w-0 flex-1 rounded-lg bg-white/10 px-3 py-2 text-base text-white outline-none focus:ring-1 focus:ring-white/50" />
          <button type="submit" disabled={!canInput || !text || text.length > TEXT_LIMIT} className="rounded-lg bg-white px-3 py-2 text-black disabled:opacity-40">{t("computer.send")}</button>
        </form>
        <p id={textHintId} role={text.length > TEXT_LIMIT || textError ? "alert" : undefined} className="text-white/70">{text.length > TEXT_LIMIT ? t("computer.textTooLong", count) : textError ?? (!canInput ? t("computer.textNeedsControl") : t("computer.textCount", count))}</p>
        <div className="flex gap-2 overflow-x-auto">{CONTROL_KEYS.map(command => <button key={command.key} type="button" disabled={!canInput} className="min-h-9 rounded-lg bg-white/10 px-3 disabled:opacity-40" onClick={() => { send({ type: "key", action: "down", ...command, modifiers: 0 }); send({ type: "key", action: "up", ...command, modifiers: 0 }); }}>{command.key}</button>)}</div>
      </div>}
    </div>
  );
}

/** Settings → Computer → Remote desktop, when one replaces T3's browser. */
export const useDesktop = () => useApp((s) => s.settings?.desktop ?? null);

/** Details owns a read-only feed until the viewer takes over. A closed viewer stays quiet
 * until the user asks to see the computer again or returns to the Computer tab. */
export function ComputerThumbnail({ bot }: { bot: Bot }) {
  const t = useT();
  const desktop = useDesktop();
  const dialog = useApp(s => typeof s.dialog === "object" && s.dialog?.kind === "computer");
  const docked = useComputerDock(s => s.slug === bot.slug);
  const collapsed = useComputerDock(s => s.slug === bot.slug && s.collapsed);
  const [paused, setPaused] = useState(false);
  const covered = dialog || docked;
  if (covered && !paused) setPaused(true);
  const preview = !desktop && !covered && !paused;
  const threadId = preview ? botMainThreadKey(bot) : null;
  const { state } = useBrowser(threadId);
  const tab = state.kind === "loading" ? null : state.index?.tabs.findLast(entry => entry.runtime === "server");
  const name = { name: bot.name };
  const open = () => {
    // Both overlays share one phone history entry. Replace Details so Back returns to chat.
    const narrow = typeof matchMedia === "function" && matchMedia(MOBILE_LAYOUT_QUERY).matches;
    useApp.setState({ dialog: { kind: "computer", slug: bot.slug }, ...(narrow && { detailsOpen: false }) });
  };
  const label = desktop ? t("computer.openDesktop", name) : collapsed ? t("computer.show", name) : t("computer.openBrowserOf", name);
  const placeholder = desktop ? t("computer.remoteDesktop") : collapsed ? label : !preview ? t("computer.browser")
    : state.kind === "loading" ? t("computer.checking") : state.kind === "error" ? t("computer.unavailable") : t("computer.noTabs");
  return <div>
    <button type="button" onClick={open} aria-label={label} className="block w-full overflow-hidden rounded-2xl border border-line bg-card text-left">
      {tab && threadId ? <ComputerScreen threadId={threadId} tabId={tab.tabId} interactive={false} className="pointer-events-none aspect-[16/10] w-full" /> : (
        <div className="grid aspect-[16/10] place-items-center p-4 text-center text-[13px] text-muted">
          <div><Monitor size={22} className="mx-auto mb-2 opacity-60" />{placeholder}</div>
        </div>
      )}
    </button>
    {!desktop && <div className="mt-2 flex items-center px-1 text-[12px] text-muted">
      <span className="min-w-0 flex-1 truncate">{tab ? tab.title || tab.url : t("computer.panelLabel", name)}</span>
      <button type="button" onClick={open} className="ml-2 shrink-0 text-fg hover:underline">{t(collapsed ? "common.show" : "common.open")}</button>
    </div>}
  </div>;
}
