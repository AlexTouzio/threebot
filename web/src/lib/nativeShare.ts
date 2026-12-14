import {
  browserShareStorage, discardShare, MAX_SHARE_TEXT, shareBase, storeTextShare,
  type ShareStorage,
} from "./shareTarget.ts";

/**
 * Native Android share handoff over WebView.postWebMessage.
 *
 * The Android shell posts `{ type: "threebot.share", text: string }` as a JSON string with one
 * transferred MessagePort to the exact gateway origin and expects `"ok"` or `"error"` back on that
 * port. Accepted text is written into the existing Web Share Target cache (shareTarget.ts) and
 * opened in the existing ShareDialog — never auto-sent, never placed in the URL, and never logged.
 */
export const NATIVE_SHARE_TYPE = "threebot.share";
/** Raw JSON string ceiling: allows MAX_SHARE_TEXT characters even with full \uXXXX escaping. */
export const MAX_NATIVE_SHARE_MESSAGE_CHARS = MAX_SHARE_TEXT * 6 + 1_024;
/** Bounded wait while a cold-start boot() is still settling auth ("unknown" | "loading"). */
export const NATIVE_SHARE_BOOT_WAIT_MS = 4_000;

export type NativeShareReply = "ok" | "error";
export type NativeShareAuth = "unknown" | "loading" | "access" | "password" | "join" | "error" | "ready";
export type NativeShareDialog = { kind: "share"; id: string };

type ReplyPort = Pick<MessagePort, "postMessage">;

export type NativeShareStore = {
  getState(): { auth: NativeShareAuth; dialog: unknown };
  subscribe(listener: (state: { auth: NativeShareAuth; dialog: unknown }) => void): () => void;
};

export type NativeShareOptions = {
  store: NativeShareStore;
  open: (dialog: NativeShareDialog) => void;
  win?: Window;
  storage?: () => ShareStorage | null;
  bootWaitMs?: number;
};

export function isHttpOrigin(origin: string): boolean {
  if (!origin || origin === "null") return false;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.origin === origin;
  } catch {
    return false;
  }
}

/**
 * True only inside Android WebView (`; wv)` in Chromium's WebView UA, preserved under UA
 * reduction) or an explicit `ThreebotAndroid` UA token. False in desktop browsers, Chrome on
 * Android, Chrome PWA, Firefox, Safari and iOS.
 */
export function isAndroidWebView(userAgent: string): boolean {
  return /\bThreebotAndroid(?:\/|\b)/.test(userAgent)
    || (/\bAndroid\b/i.test(userAgent) && /;\s*wv\)/i.test(userAgent));
}

function isTopLevelWindow(win: Window): boolean {
  try {
    return win.top === win && win.parent === win;
  } catch {
    return false;
  }
}

/**
 * Parse `{ type: "threebot.share", text: string }` from a JSON string. Rejects non-strings,
 * oversize raw messages, malformed JSON, wrong types, empty/whitespace-only text and text longer
 * than MAX_SHARE_TEXT instead of silently clipping.
 */
export function parseNativeSharePayload(data: unknown): string | null {
  if (typeof data !== "string" || data.length === 0 || data.length > MAX_NATIVE_SHARE_MESSAGE_CHARS) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, "type") || record.type !== NATIVE_SHARE_TYPE) return null;
  if (!Object.prototype.hasOwnProperty.call(record, "text") || typeof record.text !== "string") return null;
  if (record.text.length > MAX_SHARE_TEXT) return null;
  const text = record.text.trim();
  return text.length > 0 ? text : null;
}

function isNativeShareEvent(event: MessageEvent, win: Window): boolean {
  if (!isTopLevelWindow(win)) return false;
  if (!isHttpOrigin(win.location?.origin ?? "")) return false;
  if (!isAndroidWebView(win.navigator?.userAgent ?? "")) return false;
  if (event.isTrusted !== true) return false;
  // Android WebView.postWebMessage delivers to the main frame with no Window sender
  // (event.source === null) and an empty source origin (event.origin === ""), while enforcing
  // targetOrigin natively before dispatch. Any web Window — same-origin, cross-origin, or a
  // sandboxed iframe ("null") — always produces a non-empty origin string, never "".
  if (event.source !== null) return false;
  if (event.origin !== "") return false;
  return true;
}

function hasOpenDialog(dialog: unknown, doc: Document | undefined): boolean {
  if (dialog !== null && dialog !== undefined) return true;
  return Boolean(doc?.querySelector('[data-bot-modal], [role="dialog"][aria-modal="true"]'));
}

function isSameShareDialog(dialog: unknown, id: string): boolean {
  if (typeof dialog !== "object" || dialog === null) return false;
  const record = dialog as Record<string, unknown>;
  return record.kind === "share" && record.id === id;
}

function sendReply(port: ReplyPort, reply: NativeShareReply): void {
  try {
    port.postMessage(reply);
  } catch {
    // Caller may have closed the port or navigated away before the reply landed.
  }
}

function waitForAuthSettled(
  store: NativeShareStore,
  win: Window,
  timeoutMs: number,
  trackCleanup: (fn: () => void) => () => void,
): Promise<NativeShareAuth> {
  const initial = store.getState().auth;
  if (initial !== "unknown" && initial !== "loading") return Promise.resolve(initial);
  if (timeoutMs <= 0) return Promise.resolve(initial);
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof win.setTimeout> | undefined;
    let unsubscribe = () => {};
    let untrack = () => {};
    const finish = (auth: NativeShareAuth) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) win.clearTimeout(timer);
      unsubscribe();
      untrack();
      resolve(auth);
    };
    untrack = trackCleanup(() => finish("error"));
    unsubscribe = store.subscribe((state) => {
      if (state.auth !== "unknown" && state.auth !== "loading") finish(state.auth);
    });
    const current = store.getState().auth;
    if (current !== "unknown" && current !== "loading") {
      finish(current);
      return;
    }
    timer = win.setTimeout(() => finish(store.getState().auth), timeoutMs);
  });
}

/**
 * Listen for native Android WebView.postWebMessage share handoffs. No-ops outside a top-level
 * Android WebView on an HTTP(S) origin so normal browsers, Chrome PWA and subframes stay untouched.
 */
export function installNativeAndroidShare(options: NativeShareOptions): () => void {
  const win = options.win ?? (typeof window !== "undefined" ? window : undefined);
  if (!win || !isTopLevelWindow(win) || !isHttpOrigin(win.location?.origin ?? "") || !isAndroidWebView(win.navigator?.userAgent ?? "")) {
    return () => {};
  }
  const getStorage = options.storage ?? browserShareStorage;
  const { store, open } = options;
  const bootWaitMs = options.bootWaitMs ?? NATIVE_SHARE_BOOT_WAIT_MS;

  let disposed = false;
  let inFlight = false;
  const cleanups = new Set<() => void>();
  const trackCleanup = (fn: () => void) => {
    cleanups.add(fn);
    return () => { cleanups.delete(fn); };
  };

  const watchShareCleanup = (storage: ShareStorage, base: string, id: string) => {
    let done = false;
    let unsubscribe = () => {};
    let untrack = () => {};
    const stop = () => {
      if (done) return;
      done = true;
      unsubscribe();
      untrack();
    };
    const check = (state: { auth: NativeShareAuth; dialog: unknown }) => {
      if (state.auth !== "ready" || !isSameShareDialog(state.dialog, id)) {
        stop();
        // Cancel, Back, Send or sign-out: remove the shared text from Cache Storage.
        void discardShare(storage, base, id).catch(() => {});
      }
    };
    unsubscribe = store.subscribe(check);
    untrack = trackCleanup(stop);
    check(store.getState());
  };

  const handleShare = async (rawData: unknown, port: ReplyPort) => {
    if (disposed || inFlight) {
      sendReply(port, "error");
      return;
    }
    const text = parseNativeSharePayload(rawData);
    if (!text) {
      sendReply(port, "error");
      return;
    }
    inFlight = true;
    try {
      const auth = await waitForAuthSettled(store, win, bootWaitMs, trackCleanup);
      if (disposed || auth !== "ready") {
        sendReply(port, "error");
        return;
      }
      if (hasOpenDialog(store.getState().dialog, win.document)) {
        sendReply(port, "error");
        return;
      }
      const storage = getStorage();
      const base = shareBase(win.location.href);
      const payload = await storeTextShare(storage, base, text);
      if (!payload || !storage) {
        sendReply(port, "error");
        return;
      }
      const latest = store.getState();
      if (disposed || latest.auth !== "ready" || hasOpenDialog(latest.dialog, win.document)) {
        void discardShare(storage, base, payload.id).catch(() => {});
        sendReply(port, "error");
        return;
      }
      open({ kind: "share", id: payload.id });
      watchShareCleanup(storage, base, payload.id);
      sendReply(port, "ok");
    } catch {
      sendReply(port, "error");
    } finally {
      inFlight = false;
    }
  };

  const onMessage = (event: MessageEvent) => {
    if (disposed || !isNativeShareEvent(event, win)) return;
    const ports = event.ports;
    if (!ports || ports.length === 0) return;
    const port = ports[0];
    if (!port || typeof port.postMessage !== "function") return;
    if (ports.length !== 1) {
      sendReply(port, "error");
      return;
    }
    void handleShare(event.data, port);
  };

  win.addEventListener("message", onMessage);
  return () => {
    disposed = true;
    win.removeEventListener("message", onMessage);
    for (const stop of [...cleanups]) stop();
    cleanups.clear();
  };
}
