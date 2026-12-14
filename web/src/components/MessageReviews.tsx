import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, ChevronRight, CircleAlert, FilePenLine } from "lucide-react";
import { canEditAction, sameConversation, type DraftContent, type ReviewedAction } from "../../../shared/reviewed-actions.mts";
import { useT } from "../i18n";
import { conversation, reviewClient, type DraftList } from "../lib/reviewedActions";
import { threadKey } from "../lib/t3";
import { HandoffState } from "./HandoffState";
import { optionalView } from "./optionalView";
import { toast, useApp } from "../store";
import { watchDrafts } from "../store/events";
import type { ReviewEditor } from "./ReviewSheet";

// The draft editor/review modal loads only when the user opens a draft or starts forwarding a message.
const ReviewSheet = optionalView(() => import("./ReviewSheet").then((module) => module.ReviewSheet));

type Editor = ReviewEditor;
const Launcher = createContext<((itemId: string, text: string) => void) | null>(null);
const Cards = createContext<{ rows: Map<string | null, ReviewedAction[]>; open: (value: Editor) => void } | null>(null);
export const useDraftLauncher = () => useContext(Launcher);

function recipient(content: DraftContent) {
  return content.kind === "bot" ? content.to.name : content.to;
}

function status(t: ReturnType<typeof useT>, action: ReviewedAction) {
  switch (action.state) {
    case "draft": return t("draft.review");
    case "sent": return action.content.kind === "bot" ? t("draft.sent") : t("draft.accepted");
    case "sending": return t("draft.sending");
    case "declined": return t("draft.declined");
    case "failed": return t("draft.failed");
    case "unknown": return t("draft.unknown");
    case "external": return t("draft.external");
  }
}

/** One read per open conversation. The gateway's existing events channel invalidates that read. */
export function MessageReviews({ threadId, readOnly, children }: { threadId: string | null; readOnly: boolean; children: ReactNode }) {
  const t = useT();
  const [list, setList] = useState<DraftList | null>(null);
  const [editor, open] = useState<Editor | null>(null);
  const offline = useApp(s => s.offline);
  const source = useMemo(() => threadId ? conversation(threadId) : null, [threadId]);
  const api = useMemo(() => source ? reviewClient(source) : null, [source]);
  const ticket = useRef(0);
  const refresh = useCallback(async () => {
    if (!api || offline) return;
    const seq = ++ticket.current;
    try {
      const result = await api.list();
      if (ticket.current === seq && Array.isArray(result?.actions)) setList(result);
    } catch { /* Older and temporarily unavailable gateways still have normal chat. */ }
  }, [api, offline]);
  useEffect(() => {
    if (!source || offline) return;
    void refresh();
    const stop = watchDrafts(scope => { if (!scope || sameConversation(scope, source)) void refresh(); });
    const resume = () => { if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", resume);
    return () => { ticket.current++; stop(); document.removeEventListener("visibilitychange", resume); };
  }, [source, refresh, offline]);
  const rows = useMemo(() => {
    const map = new Map<string | null, ReviewedAction[]>();
    for (const action of list?.actions ?? []) {
      const values = map.get(action.itemId) ?? [];
      values.push(action);
      map.set(action.itemId, values);
    }
    return map;
  }, [list]);
  const draft = editor?.draft;
  const cards = useMemo(() => ({ rows, open }), [rows]);
  const launch = useCallback((itemId: string, text: string) => {
    const previous = rows.get(itemId)?.find(row => canEditAction(row) || row.state === "sending");
    open(previous ? { draft: previous } : { itemId, text });
  }, [rows]);
  return <Launcher value={list && !readOnly && !offline ? launch : null}>
    <Cards value={cards}>{children}</Cards>
    {editor && api && list && source && <ReviewSheet
      key={draft ? draft.id + ":" + draft.revision : editor.itemId}
      onFail={() => { toast(t("chat.needsConnection")); open(null); }}
      editor={editor} latest={draft && list.actions.find(row => row.id === draft.id)}
      readOnly={readOnly || offline} api={api} list={list} open={open} refresh={refresh}
      record={action => {
        ticket.current++;
        setList(current => current && ({ ...current, actions: [...current.actions.filter(a => a.id !== action.id), action] }));
      }}
    />}
  </Launcher>;
}

export function ReviewCards({ itemId = null, visible }: { itemId?: string | null; visible?: { kind: string; id: string }[] }) {
  const context = useContext(Cards);
  let values = context?.rows.get(itemId);
  // Pending drafts must remain actionable even if the source row is outside the history window.
  if (visible && context?.rows.size) {
    const anchors = new Set(visible.filter(row => row.kind === "bot" || row.kind === "user").map(row => row.id));
    values = [...context.rows].flatMap(([id, entries]) => !id ? entries : anchors.has(id) ? [] :
      entries.filter(row => canEditAction(row) || row.state === "sending" || row.state === "unknown"));
  }
  if (!values?.length || !context) return null;
  return <CardList values={values} open={context.open} />;
}

function CardList({ values, open }: { values: ReviewedAction[]; open: (value: Editor) => void }) {
  const t = useT();
  const active = values.filter(a => canEditAction(a) || a.state === "sending" || a.state === "unknown");
  const history = values.filter(a => !active.includes(a));
  const card = (action: ReviewedAction) => {
    const pending = canEditAction(action);
    const Icon = action.state === "sent" ? Check : action.state === "failed" || action.state === "unknown"
      ? CircleAlert : action.state === "external" ? ArrowUpRight : FilePenLine;
    return <button key={action.id} type="button" onClick={() => open({ draft: action })}
      className={"flex min-h-11 max-w-full items-center gap-2 rounded-2xl text-left text-[13px] hover:bg-hover " +
        (pending ? "w-full bg-card px-3 py-2.5" : "px-2 py-1 text-muted")}>
      <Icon aria-hidden="true" size={16} className="shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{status(t, action)} · <bdi>{recipient(action.content)}</bdi>{handoff(action)}</span>
        {pending && <span className="block truncate text-muted">{action.content.kind === "email" ? action.content.subject : action.content.text}</span>}
      </span>
      <ChevronRight className="shrink-0" size={14} aria-hidden="true" />
    </button>;
  };
  return <div className="my-1 min-w-0 space-y-1">
    {history.length > 1 && <details className="text-xs text-muted"><summary className="cursor-pointer p-2">{t("draft.previous", { count: history.length - 1 })}</summary>{history.slice(0, -1).map(card)}</details>}
    {history.slice(-1).map(card)}
    {active.map(card)}
  </div>;
}

/** After a reviewed handoff, what the recipient did with it. Sender IDs are only comparable on one machine. */
function handoff(action: ReviewedAction) {
  const { content, source } = action;
  if (action.state !== "sent" || content.kind !== "bot" || content.to.environmentId !== source.environmentId) return null;
  const to = content.to.environmentId === "local" ? { threadId: content.to.threadId } : content.to;
  return <HandoffState compact prefix=" · " recipient={threadKey(to)} sender={source.threadId} id={action.receiptId ?? action.id} />;
}
