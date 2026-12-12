import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowLeft, ChevronRight, FolderKanban, Map as MapIcon } from "lucide-react";
import { botReferenceKey, openBotMap, openProjects, selectThread, useApp, useProjectsOn } from "../store";
import { isSettled } from "../store/botsSlice";
import { readThreadGroupsSetting } from "../store/threadsSlice";
import { threadTarget } from "../lib/t3";
import { groupedList, placeDifferences, placeOf } from "../lib/threadGroups";
import type { ThreadGroup } from "../lib/types";
import { WORK_DAY, type WorkRow, type WorkState } from "../lib/workOverview";
import { Avatar } from "./Avatar";
import { useWorkRows } from "./useWorkOverview";
import { PendingThreadCards } from "./RunControls";
import { ThreadGroupHeading, ThreadPlaceDetail } from "./ThreadGroupHeading";
import { followBoard, isOpenTask, timeAgo, useBoard } from "../lib/projects";
import { useFormat, useT, type MessageKey, type TranslateFn } from "../i18n";

const groups = [
  { id: "needs", labelKey: "nav.needsYou" },
  { id: "working", labelKey: "common.working" },
  { id: "done", labelKey: "common.done" },
] as const satisfies ReadonlyArray<{ id: "needs" | "working" | "done"; labelKey: MessageKey }>;
type Filter = "all" | (typeof groups)[number]["id"];
const filters: { id: Filter; labelKey: MessageKey }[] = [{ id: "all", labelKey: "common.all" }, ...groups];
const step = (key: string) => key === "j" || key === "ArrowDown" ? 1 : key === "k" || key === "ArrowUp" ? -1 : 0;

const STATUS_KEY: Record<WorkState["status"], MessageKey> = {
  "Needs you": "nav.needsYou",
  Failed: "common.failed",
  Working: "common.working",
  Completed: "common.completed",
  Cancelled: "common.cancelled",
};

function elapsed(at: string, now: number, t: TranslateFn) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(at)) / 60_000));
  if (!Number.isFinite(minutes)) return null;
  if (minutes === 0) return t("work.elapsed.underMinute");
  const hours = Math.floor(minutes / 60);
  return hours ? t("work.elapsed.hoursMinutes", { hours, minutes: minutes % 60 }) : t("work.elapsed.minutes", { minutes });
}

/** A T3 thread group's rows in one section. Each row shows only what differs from its siblings. */
function WorkGroup({ group, rows, now }: { group: ThreadGroup; rows: WorkRow[]; now: number }) {
  const t = useT();
  const threads = useApp((s) => s.threads);
  const show = placeDifferences(rows.map((row) => row.place ?? placeOf(undefined)));
  // Settle leaves a Bot's own conversation open.
  const settle = rows.filter((row) => threadTarget(row.id).threadId !== row.bot.mainThreadId && !isSettled(threads[row.id])).map((row) => row.id);
  return <li data-work-group={group.id} className="min-w-0 border-b border-line last:border-b-0">
    <ThreadGroupHeading group={group} rows={rows.map((row) => ({ key: row.id, title: row.title }))} settle={settle} />
    <ul aria-label={t("work.groupAria", { name: group.name })} className="ml-3.5 min-w-0 border-l border-line pl-1">
      {rows.map((row) => <WorkItem key={row.id} row={row} now={now} place={row.place && <ThreadPlaceDetail place={row.place} show={show} />} />)}
    </ul>
  </li>;
}

function WorkItem({ row, now, place }: { row: WorkRow; now: number; place?: ReactNode }) {
  const t = useT();
  const format = useFormat();
  const { bot, id, title, status, at } = row;
  const target = threadTarget(id);
  const route = new URLSearchParams({ bot: botReferenceKey(bot), thread: target.threadId });
  if (target.environmentId) route.set("environment", target.environmentId);
  const threadLink = `/api/thread-link?environmentId=${encodeURIComponent(target.environmentId ?? "")}&threadId=${encodeURIComponent(target.threadId)}`;
  const href = row.inApp ? `?${route}` : threadLink;
  const detail = row.group === "working" && at ? elapsed(at, now, t) : row.group === "done" || row.status === "Failed" ? timeAgo(row.at, now, t, format) : null;
  return <li className="min-w-0 border-b border-line last:border-b-0">
    <a href={href} target={row.inApp ? undefined : "_blank"} rel={row.inApp ? undefined : "noreferrer"} data-work-row className="flex min-h-14 min-w-0 items-center gap-2.5 rounded-xl px-2.5 py-2 hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent" onClick={(event) => {
      if (row.inApp && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        selectThread(bot, id);
      }
    }}>
      <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} size={32} />
      <span className="min-w-0 flex-1">
        <span className="block break-words text-[14px] leading-5">{title}</span>
        {place
          ? <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12.5px] leading-[18px] text-muted"><span className="max-w-full truncate">{bot.name}</span>{place}</span>
          : <span className="block truncate text-[12.5px] leading-[18px] text-muted">{bot.name}</span>}
      </span>
      <span className="flex shrink-0 flex-col items-end text-[12px]">
        <span className={clsx(status === "Needs you" ? "text-attention" : status === "Failed" ? "text-danger" : status === "Completed" ? "text-success" : "text-muted")}>{t(STATUS_KEY[status])}</span>
        {detail && <time dateTime={at ?? undefined} className="tabular-nums text-muted">{detail}</time>}
      </span>
      <ChevronRight size={15} aria-hidden="true" className="shrink-0 text-muted" />
    </a>
    {row.group === "needs" && row.request && (row.request.kind === "inline"
      ? <PendingThreadCards bot={bot} threadId={id} requestId={row.request.id} />
      : <a className="mx-3 mb-2 inline-flex min-h-10 items-center text-[13px] text-accent underline" target="_blank" rel="noreferrer"
          href={`${threadLink}&handoff=t3`}>{t("nav.workRespondInT3")}</a>)}
  </li>;
}

function ProjectsLink() {
  const t = useT();
  // Only watch the board while its count is on screen.
  useEffect(() => followBoard(), []);
  const count = useBoard(s => s.status === "ready" ? Object.values(s.items).filter(isOpenTask).length : null);
  return <button type="button" className="inline-flex min-h-10 items-center gap-1.5 rounded-xl px-2 hover:bg-hover" onClick={() => openProjects()} aria-label={t("nav.projects")} aria-description={count === null ? t("nav.projectsDesc") : t("projects.openTodosCount", { count })}>
    <FolderKanban size={16} aria-hidden="true" />{t("nav.projects")}{count !== null && <span className="text-muted tabular-nums">{count}</span>}
  </button>;
}

export function WorkPage({ onBack }: { onBack?: () => void }) {
  const t = useT();
  const rows = useWorkRows();
  const projectsOn = useProjectsOn();
  const botCount = useApp(s => Object.values(s.bots).filter(bot => !bot.hidden).length);
  const [now, setNow] = useState(Date.now);
  const [filter, setFilter] = useState<Filter>("all");
  const list = useRef<HTMLDivElement>(null);
  // Thread groups may have been turned on or off in T3 Code since each machine was last read.
  useEffect(() => {
    void readThreadGroupsSetting();
    for (const machine of useApp.getState().machines ?? []) {
      if (!machine.local && machine.route === "direct" && machine.status === "online") void readThreadGroupsSetting(machine.environmentId);
    }
  }, []);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  // j/k or the arrow keys move between rows; Enter opens the focused one. Typing in a card is left alone.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const delta = step(event.key);
      if (!delta || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || useApp.getState().dialog) return;
      if (event.target instanceof Element && event.target.closest("input,textarea,select,[contenteditable=true]")) return;
      const links = [...list.current?.querySelectorAll<HTMLElement>("[data-work-row]") ?? []];
      if (!links.length) return;
      event.preventDefault();
      const index = links.indexOf(document.activeElement as HTMLElement);
      links[index < 0 ? delta > 0 ? 0 : links.length - 1 : Math.min(links.length - 1, Math.max(0, index + delta))].focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const visible = rows.filter((row) => row.group !== "done" || Date.parse(row.at) >= now - WORK_DAY);
  const count = (id: Filter) => id === "all" ? visible.length : visible.filter((row) => row.group === id).length;
  const shown = groups.filter(({ id }) => filter === "all" || filter === id);
  return <div className="flex min-w-0 flex-1 flex-col">
    <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-2 sm:px-6">
      {onBack && <button className="grid size-10 place-items-center rounded-full hover:bg-hover" aria-label={t("common.back")} onClick={onBack}><ArrowLeft size={20} aria-hidden="true" /></button>}
      <h1 className="text-[20px] font-medium">{t("nav.work")}</h1>
      <div className="ms-auto flex flex-wrap items-center gap-1 text-[13px]">
        {projectsOn && <ProjectsLink />}
        <button type="button" className="inline-flex min-h-10 items-center gap-1.5 rounded-xl px-2 hover:bg-hover" onClick={openBotMap} aria-label={t("nav.botMap")} aria-description={t("nav.botMapCount", { count: botCount })}>
          <MapIcon size={16} aria-hidden="true" />{t("nav.botMap")}<span className="text-muted tabular-nums">{botCount}</span>
        </button>
      </div>
    </header>
    <div ref={list} aria-keyshortcuts="j k ArrowDown ArrowUp" className="scroll-thin min-h-0 flex-1 overflow-y-auto px-3 pt-4 pb-8 sm:px-6 sm:pt-6">
      <div className="mx-auto flex max-w-[720px] flex-col gap-5">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("work.filterAria")}>
          {filters.map(({ id, labelKey }) => <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)}
            className={clsx("rounded-full px-3 py-1 text-[13px]", filter === id ? "bg-pill text-pill-fg" : "bg-hover text-muted")}>
            {t(labelKey)} <span className="tabular-nums opacity-70">{count(id)}</span>
          </button>)}
        </div>
        {!shown.some(({ id }) => count(id)) && <p className="px-1 text-[13.5px] text-muted">{filter === "needs" ? t("nav.needsYouSummary", { count: 0 }) : t("nav.workEmpty")}</p>}
        {shown.map(({ id, labelKey }) => {
          const items = visible.filter((row) => row.group === id);
          if (!items.length) return null;
          return <section key={id} aria-labelledby={`work-${id}`}>
            <h2 id={`work-${id}`} className={clsx("mb-2 px-1 text-[13.5px] font-medium", filter !== "all" && "sr-only")}>{t(labelKey)}</h2>
            <ul className="rounded-2xl border border-line bg-card p-1">
              {groupedList(items, (row) => row.threadGroup ?? null).map((entry) => entry.kind === "row"
                ? <WorkItem key={entry.row.id} row={entry.row} now={now} />
                : <WorkGroup key={`group:${entry.group.id}`} group={entry.group} rows={entry.rows} now={now} />)}
            </ul>
          </section>;
        })}
      </div>
    </div>
  </div>;
}
