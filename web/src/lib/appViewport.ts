import { MOBILE_LAYOUT_QUERY } from "./layout";

// The app shell on a phone's visible viewport. useVisualViewport (beside this file) does the same for
// a single full-window panel; this one sizes the whole app once, at startup.

/** Less than this between the tallest viewport and the visible one is browser chrome, not a keyboard. */
export const KEYBOARD_MIN_HEIGHT = 150;

export type ViewportReading = {
  /** The layout viewport, which an iOS keyboard leaves alone and Android's `resizes-content` shrinks. */
  innerWidth: number;
  innerHeight: number;
  /** The visual viewport: what is left above the keyboard. */
  height: number;
  offsetTop: number;
  scale: number;
  /** Whether a text field has focus: only then is a shorter viewport a keyboard. */
  editing: boolean;
};

/**
 * Where the app shell goes on a phone: over the visible viewport, and whether the keyboard is up.
 * `tallest` keeps the tallest viewport seen per width, so a keyboard that resizes the layout
 * (Android) is told apart from one that only covers it (iOS) and from a rotation. Pinch zoom
 * returns null: the page is magnified, not shorter, and the shell keeps its layout size.
 */
export function appViewport(reading: ViewportReading, tallest: Map<number, number>): { height: number; top: number; keyboard: boolean } | null {
  if (Math.abs(reading.scale - 1) > 0.01) return null;
  const full = Math.max(tallest.get(reading.innerWidth) ?? 0, reading.innerHeight, reading.height);
  tallest.set(reading.innerWidth, full);
  const height = Math.round(reading.height);
  return { height, top: Math.max(0, Math.round(reading.offsetTop)), keyboard: reading.editing && full - height >= KEYBOARD_MIN_HEIGHT };
}

function editing(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element instanceof HTMLTextAreaElement) return !element.readOnly;
  if (element instanceof HTMLInputElement) return !element.readOnly && !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(element.type);
  return element.isContentEditable;
}

/**
 * On a phone, keep the app shell on the visible viewport (`--app-height`, `--app-top` on <html>,
 * read by index.css) and mark `data-keyboard` while the keyboard is up. An iOS keyboard covers the
 * page instead of resizing it, so without this the browser pans the whole app up and the chat header
 * leaves the screen; and the home-indicator inset under the composer is wasted behind the keyboard.
 */
export function trackAppViewport(win: Window = window): () => void {
  const visual = win.visualViewport;
  if (!visual) return () => {};
  const root = win.document.documentElement;
  const mobile = win.matchMedia(MOBILE_LAYOUT_QUERY);
  const tallest = new Map<number, number>();
  let frame = 0;
  const clear = () => {
    root.style.removeProperty("--app-height");
    root.style.removeProperty("--app-top");
    delete root.dataset.keyboard;
  };
  const apply = () => {
    frame = 0;
    const fit = mobile.matches ? appViewport({ innerWidth: win.innerWidth, innerHeight: win.innerHeight, height: visual.height, offsetTop: visual.offsetTop, scale: visual.scale, editing: editing(win.document.activeElement) }, tallest) : null;
    if (!fit) return clear();
    root.style.setProperty("--app-height", `${fit.height}px`);
    root.style.setProperty("--app-top", `${fit.top}px`);
    if (fit.keyboard) root.dataset.keyboard = "open";
    else delete root.dataset.keyboard;
  };
  // One update per frame: iOS reports every step of the keyboard's slide.
  const update = () => { if (!frame) frame = win.requestAnimationFrame(apply); };
  apply();
  visual.addEventListener("resize", update);
  visual.addEventListener("scroll", update);
  win.addEventListener("resize", update);
  // Home Screen apps can resume with new geometry without a viewport resize.
  win.addEventListener("pageshow", update);
  win.document.addEventListener("visibilitychange", update);
  win.addEventListener("focusin", update);
  win.addEventListener("focusout", update);
  mobile.addEventListener("change", update);
  return () => {
    if (frame) win.cancelAnimationFrame(frame);
    visual.removeEventListener("resize", update);
    visual.removeEventListener("scroll", update);
    win.removeEventListener("resize", update);
    win.removeEventListener("pageshow", update);
    win.document.removeEventListener("visibilitychange", update);
    win.removeEventListener("focusin", update);
    win.removeEventListener("focusout", update);
    mobile.removeEventListener("change", update);
    clear();
  };
}
