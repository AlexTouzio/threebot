import { columnWidth, MOBILE_LAYOUT_QUERY, type Column } from "../lib/layout";
import { chatOnScreen } from "../lib/notificationDots";
import { threadClient, threadKey, threadTarget } from "../lib/t3";
import { get, set, useApp, type Dialog, type ToastLink } from "./context";
import { stopRoomPoll } from "./roomsSlice";
import { flushThreadItems } from "./threadsSlice";

export function select(slug: string | null) {
  // The chat being left and the one opening show their latest streamed text, not a frame-old copy.
  flushThreadItems();
  stopRoomPoll();
  set({ selected: slug, selectedThreadId: null, exchangeBotSlug: null, page: null, projectItemId: null, selectedRoom: null, roomView: null, roomStale: false, roomMissing: false, roomGone: false, roomError: null });
  if (slug) localStorage.setItem("bot.selected", slug);
  const state = get();
  const bot = slug ? state.bots[slug] : null;
  if (bot?.mainThreadId) {
    const env = bot.activeEnvironmentId ?? bot.environmentId;
    const key = env && env !== "local" ? threadKey({ environmentId: env, threadId: bot.mainThreadId }) : bot.mainThreadId;
    // Selecting a Bot in a hidden tab or behind a modal is not reading its chat.
    const onScreen = chatOnScreen(state, bot, key, {
      visible: typeof document === "undefined" || document.visibilityState === "visible",
      narrow: typeof matchMedia === "function" && matchMedia(MOBILE_LAYOUT_QUERY).matches,
    });
    if (onScreen) threadClient(key).dispatch({ type: "thread.visit", threadId: threadTarget(key).threadId, visitedAt: new Date().toISOString() }).catch(() => {});
  }
}

export function openExchange(otherSlug: string | null) {
  if (otherSlug && !get().bots[otherSlug] && !get().historicalBots[otherSlug]) return;
  set({ exchangeBotSlug: otherSlug });
}

export function setDetailsOpen(open: boolean) {
  set({ detailsOpen: open });
  localStorage.setItem("bot.details", open ? "1" : "0");
}

export function setSidebarCompact(compact: boolean) {
  set({ sidebarCompact: compact });
  localStorage.setItem("bot.sidebar.compact", compact ? "1" : "0");
}

export function setColumnWidth({ column, width, persist = true }: { column: Column; width: number; persist?: boolean }) {
  const next = columnWidth(column, width);
  set(column === "sidebar" ? { sidebarWidth: next } : { detailsWidth: next });
  if (persist) localStorage.setItem(`bot.${column}.width`, String(next));
}

/** Settings → Labs → Projects board. Off until the settings say otherwise. */
export const useProjectsOn = () => useApp((s) => s.settings?.beta?.projects === true && s.user?.role !== "member");
/** Executor's connected apps are a Labs feature (Settings → Labs), off unless switched on. */
export const useExecutorOn = () => useApp((s) => s.settings?.beta?.executor === true && s.user?.role !== "member");

/** Open the Projects page, optionally on one item. */
export function openProjects(itemId: string | null = null) {
  set({ page: "projects", projectItemId: itemId, exchangeBotSlug: null, dialog: null });
}

export function openBotMap() {
  // The Bot Map reads every Bot's exchanges: admins only in team mode.
  if (get().user?.role === "member") return;
  set({ page: "map", projectItemId: null, exchangeBotSlug: null, dialog: null, detailsOpen: false });
}

export function openWork() {
  set({ page: "work", projectItemId: null, exchangeBotSlug: null, dialog: null, detailsOpen: false });
}

export function openDialog(dialog: Dialog) {
  set({ dialog });
}

/** Settings → Apps: what Bots can use (MCP servers and hosted apps), from the sidebar, ⌘K or a link. */
export function openApps() {
  // Connected apps and MCP servers are set up by admins.
  if (get().user?.role === "member") return;
  set({ settingsPane: "apps", dialog: "settings" });
}

export function toast(msg: string, link: ToastLink | null = null) {
  set({ toast: msg, toastLink: link });
  window.setTimeout(() => get().toast === msg && set({ toast: null, toastLink: null }), msg.length > 80 || link ? 12_000 : 3500);
}
