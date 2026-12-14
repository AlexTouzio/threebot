import { useEffect, useState } from "react";
import { api, type InstallKind, type ReleaseInfo, type SystemInfo, type UpdateNotice } from "../lib/api";
import { openDialog, toast, useApp } from "../store";

/** Resolve how the gateway is installed, staying backwards-compatible with older gateways without `installKind`. */
export function resolveInstallKind(info: Pick<SystemInfo, "installed" | "installKind"> | null | undefined): InstallKind {
  if (info?.installKind === "runtime" || info?.installKind === "windows-installer" || info?.installKind === "source") {
    return info.installKind;
  }
  return info?.installed ? "runtime" : "source";
}

export type UpdateNoticeInfo = {
  version: string;
  installable: boolean;
  installKind: InstallKind;
  canUpdate: boolean;
  canAutoUpdate: boolean;
  release: ReleaseInfo;
};

// Sidebar, Settings, automatic update notices and the changelog share one gateway read.
// A late response from a previous login must never reach the next session.
const subscribers = new Set<(info: SystemInfo) => void>();
let latest: SystemInfo | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let loading: Promise<SystemInfo> | undefined;

function refresh() {
  // Versions and updates are the admins' to manage: a team member's app never asks.
  if (loading || useApp.getState().user?.role === "member") return;
  const request = loading = api.system();
  void request.then(info => {
    if (request !== loading) return;
    latest = info;
    for (const listener of subscribers) listener(info);
  }).catch(() => { /* Keep the last known state while offline. */ }).finally(() => {
    if (request === loading) loading = undefined;
  });
}

export function watchSystem(listener: (info: SystemInfo) => void) {
  subscribers.add(listener);
  if (latest) listener(latest);
  if (!timer) {
    refresh();
    timer = setInterval(refresh, 120_000);
  }
  return () => {
    subscribers.delete(listener);
    if (!subscribers.size) {
      clearInterval(timer);
      timer = undefined;
      loading = undefined;
      latest = undefined;
    }
  };
}

export function useUpdateNotice() {
  const [notice, setNotice] = useState<UpdateNoticeInfo | null>(null);
  useEffect(() => watchSystem(s => {
    if (!s.updateAvailable || !s.latest) return setNotice(null);
    const installKind = resolveInstallKind(s);
    const canAutoUpdate = s.canAutoUpdate ?? (installKind === "runtime" && s.installed && s.service);
    const canUpdate = s.canUpdate ?? (canAutoUpdate || installKind === "windows-installer");
    setNotice({ version: s.latest.version, installable: canUpdate, installKind, canUpdate, canAutoUpdate, release: s.latest });
  }), []);
  return notice;
}

/** The one line the app shows after an automatic update, with a link to the release's notes. */
export function updateNoticeText(notice: UpdateNotice): { text: string; link: string } {
  const v = `v${notice.version}`;
  if (notice.kind === "updated") return { text: `Updated to ${v}.`, link: "What's new" };
  if (notice.kind === "rolledBack") return { text: `${v} didn't start, so Threebot went back to v${notice.from}.`, link: `About ${v}` };
  if (notice.kind === "failed") return { text: `Couldn't update to ${v} automatically. Update from Settings → Updates when you like.`, link: `About ${v}` };
  return { text: `${v} is ready, but your Bots have been busy for a day. Update from Settings → Updates when they're free.`, link: "What's new" };
}

/** Settings → Updates, where the notes of the running version and of a newer one show. */
export function openUpdates() {
  useApp.setState({ settingsPane: "updates" });
  openDialog("settings");
}

/** The gateway forgets an automatic update notice once it has been shown. */
export function useAutoUpdateNotice() {
  useEffect(() => watchSystem(({ notice }) => {
    if (!notice) return;
    const { text, link } = updateNoticeText(notice);
    const inApp = notice.kind === "updated" || notice.kind === "waited";
    toast(text, { href: notice.url, label: link, ...(inApp ? { open: openUpdates } : {}) });
    void api.dismissUpdateNotice(notice.at).catch(() => {});
  }), []);
}
