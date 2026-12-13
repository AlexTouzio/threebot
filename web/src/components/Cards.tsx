import { memo, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent } from "react";
import { flushSync } from "react-dom";
import clsx from "clsx";
import { Check, Clock, ExternalLink, Eye, EyeOff, FileText, KeyRound, Lock, Monitor, Pencil, Send, ShieldAlert, Square, Sparkles, X } from "lucide-react";
import { Avatar } from "./Avatar";
import { SubagentRow } from "./ThreadFamily";
import { sameTaskBot } from "../lib/threadFamily";
import { Pill, Spinner } from "./ui";
import { answerQuestion, answerSecret, assetUrl, dismissQuestion, openDialog, respondRequest, saveSettings, selectThread, toast, useApp } from "../store";
import { timeAgo } from "../lib/projects";
import { botMainThreadKey } from "../lib/botThreads";
import { threadTarget } from "../lib/t3";
import { clockTime, dayLabel, fullDay, fullTime } from "../lib/messageTime";
import { assetKey, assetSource } from "../lib/assetCopies";
import type { Entry } from "../lib/transcript";
import type { Bot } from "../lib/types";
import { approvalDecision, approvalOptions, customQuestionAnswer, questionAnswers, requestQuestions, requestStatus, secretInputs, secretLink, secretStatus, type ApprovalDecision, type SecretInput, type QuestionAnswers } from "../lib/runtimeRequests";
import { finishQuestionDraft, questionDraft } from "../lib/questionDrafts";
import { canFollowUpExpired, expiredQuestionMessage } from "../lib/questionFollowUp";
import { messageCommand, useWorkCommand } from "../lib/runtimeApi";
import { useVisualViewport } from "../lib/useVisualViewport";
import "./RequestCards.css";
import "./AutomatedCard.css";
import "./PageCard.css";
import { ResourceComposer } from "./WorkspaceResource";
import { HtmlRenderFrame } from "./HtmlRenderFrame";
import { LazyHtmlRenderDialog } from "./LazyHtmlRenderDialog";
import {
  approvalReceiptFromItem,
  questionReceiptFromItem,
  RequestReceipt,
  RequestSeal,
  RuleActionMenu,
  secretReceiptFromItem,
  type ApprovalRulePayload,
} from "./RequestReceipt";
import { useFormat, useT, type MessageKey } from "../i18n";

export function DateSep({ at }: { at: string }) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  return <div className="py-3 text-center text-[12px] text-muted"><time dateTime={at} title={fullDay(date)}>{dayLabel(date)}</time></div>;
}

/** A bubble's time of day. Hover shows the full date; a tap toggles it, for touch screens. */
export function MessageTime({ at, align = "start", className }: { at: string; align?: "start" | "end"; className?: string }) {
  const [full, setFull] = useState(false);
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  const long = fullTime(date);
  return <button type="button" aria-label={long} aria-pressed={full} title={long} onClick={() => setFull((value) => !value)} className={clsx("max-w-full cursor-pointer select-none rounded-sm text-[11px] leading-4 text-muted pointer-coarse:min-h-6 tabular-nums focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent", align === "end" ? "text-end" : "text-start", className)}>
    <time dateTime={at}>{full ? long : clockTime(date)}</time>
  </button>;
}

const EVENT_ICON = {
  routine: <Clock size={13} />,
  memory: <Sparkles size={13} />,
  rename: <Pencil size={12} />,
  send: <Send size={12} />,
  task: <Sparkles size={13} />,
  stop: <Square size={11} />,
  file: <FileText size={13} />,
  vault: <KeyRound size={12} />,
};

export function EventLine({ entry }: { entry: Extract<Entry, { kind: "event" }> }) {
  return (
    <div className="fade-up flex items-center justify-center gap-1.5 py-2 text-[13px] text-muted">
      <span>{entry.text}</span>
      {entry.bot ? <Avatar shape={entry.bot.shape} color={entry.bot.color} picture={entry.bot.avatarImage} petdex={entry.bot.avatarPetdex} size={14} /> : entry.icon && entry.icon !== "send" && <span className="opacity-80">{EVENT_ICON[entry.icon]}</span>}
      {entry.strong && <span className="text-fg">{entry.strong}</span>}
    </div>
  );
}

const ROUTINE_STATE_KEY = {
  finished: "bots.routines.statusCompleted",
  passed: "bots.routines.statusPassed",
  failed: "bots.routines.statusFailed",
  waiting: "bots.routines.statusNeedsAttention",
  running: "bots.routines.statusRunning",
  stopped: "bots.routines.statusStopped",
  unavailable: "bots.routines.statusUnavailable",
} as const satisfies Record<string, MessageKey>;

/** A routine's report, derived from T3's run; it is not a model turn and never wakes the Bot. */
export function RoutineReportLine({ entry, bot }: { entry: Extract<Entry, { kind: "routine-report" }>; bot: Bot }) {
  const t = useT();
  const format = useFormat();
  const state = t(ROUTINE_STATE_KEY[entry.state]);
  return (
    <div role="group" aria-label={t("cards.routine.reportAria", { bot: bot.name, title: entry.title, state })} className="fade-up flex flex-wrap items-center justify-start gap-x-2 gap-y-1 py-2 text-left text-[13px] text-muted sm:justify-center sm:text-center">
      <Clock size={13} className="shrink-0 opacity-80" aria-hidden="true" />
      <Avatar shape={bot.shape} color={bot.color} picture={bot.avatarImage} petdex={bot.avatarPetdex} size={14} />
      <span className="sr-only">{bot.name}</span>
      <span className="break-words text-fg">{entry.title}</span>
      <span className={clsx("shrink-0", entry.state === "failed" ? "text-danger" : entry.state === "waiting" ? "text-attention" : entry.state === "running" || entry.state === "passed" ? "text-muted" : "text-fg")}>{state}</span>
      <span className={clsx("line-clamp-2 min-w-0 flex-1 sm:line-clamp-1 sm:flex-none", entry.state === "failed" ? "text-danger" : entry.state === "passed" ? "text-muted" : "text-fg")}>{entry.summary}</span>
      <time dateTime={entry.at} className="shrink-0 text-[12px]">{timeAgo(entry.at, Date.now(), t, format)}</time>
      {entry.threadId && <button type="button" aria-label={t("cards.routine.openConversationAria", { title: entry.title })} className="inline-flex min-h-6 min-w-6 shrink-0 items-center px-1 underline underline-offset-2 hover:text-fg max-sm:min-h-11" onClick={() => selectThread(bot, entry.threadId!)}>{t("common.open")}</button>}
    </div>
  );
}

export function AutomatedCard({ entry }: { entry: Extract<Entry, { kind: "automated" }> }) {
  const t = useT();
  const { message, fromBot } = entry;
  return <div className="automated-card fade-up">
    <div className="automated-head">
      {fromBot ? <Avatar shape={fromBot.shape} color={fromBot.color} picture={fromBot.avatarImage} petdex={fromBot.avatarPetdex} size={20} /> : <Clock size={15} aria-hidden="true" />}
      <span className="automated-title">{message.summary}</span>
      <span className="automated-from">{t("cards.automated.from", { from: message.from })}</span>
    </div>
    {message.issues.length > 0 && <ul className="automated-issues">
      {message.issues.map((issue) => <li key={issue.id} data-level={issue.level} title={issue.detail}>
        <span className="automated-dot" aria-hidden="true" />
        <span className="automated-issue">{issue.title}</span>
        {issue.state && <span className="automated-state">{issue.state}</span>}
        <span className="sr-only">{issue.level}</span>
      </li>)}
    </ul>}
    <details className="automated-details">
      <summary>{t("bots.instructions.title")}</summary>
      <div className="automated-body">{message.text}</div>
    </details>
  </div>;
}

export function CardShell({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={clsx("fade-up my-1.5 w-full max-w-[560px] rounded-[18px] bg-card p-1.5", className)}>{children}</div>;
}

export function CardHeader({ icon, title, status }: { icon: React.ReactNode; title: string; status?: React.ReactNode }) {
  return (
    <div className="flex h-8 items-center gap-2 px-2.5 text-[13px]">
      <span className="text-muted">{icon}</span>
      <span className="font-medium">{title}</span>
      <span className="ml-auto text-[12.5px] text-muted">{status}</span>
    </div>
  );
}

// A fulfilled RPC acknowledges submission. Only server snapshots resolve cards.
// The ref also guards multiple events before React commits disabled controls.
type ResponseState = "idle" | "submitting" | "submitted" | "error";
export function useRequestResponse(pending: boolean) {
  const [state, setState] = useState<ResponseState>("idle");
  const locked = useRef(false);
  const canRespond = useRef(pending);
  canRespond.current = pending;
  const send = async (action: () => Promise<void>, onSubmitted?: () => void) => {
    if (!canRespond.current || locked.current) return;
    locked.current = true;
    setState("submitting");
    try {
      await action();
      onSubmitted?.();
      setState("submitted");
    } catch {
      // Never render raw transport errors: secret providers may echo input.
      locked.current = false;
      setState("error");
    }
  };
  return { state, send, disabled: !pending || state === "submitting" || state === "submitted" };
}

export function ResponseFeedback({ pending, state }: { pending: boolean; state: ResponseState }) {
  const t = useT();
  if (!pending || state === "idle") return null;
  return <div role={state === "error" ? "alert" : "status"} className={clsx("px-2.5 pt-2 pb-1 text-[12.5px]", state === "error" ? "text-danger" : "text-muted")}>
    {state === "error" ? t("cards.response.error") : state === "submitting" ? t("cards.response.sending") : t("cards.response.sentWaiting")}
  </div>;
}

// ---------- approval ----------
type ApprovalProps = { entry: Extract<Entry, { kind: "approval" }>; threadId: string };
export function ApprovalCard(props: ApprovalProps) {
  return <ApprovalRequestCard key={`${props.threadId}:${props.entry.item.id}:${props.entry.item.requestId}`} {...props} />;
}

function ApprovalRequestCard({ entry, threadId }: ApprovalProps) {
  const t = useT();
  const { item, request } = entry;
  const status = requestStatus(item, request);
  const pending = status === "pending";
  const response = useRequestResponse(pending);
  const decided = approvalDecision(item, request);
  const options = approvalOptions(item.options);
  const botSlug = useApp((s) => Object.values(s.bots).find((b) => b.mainThreadId === threadId)?.slug);
  const kindLabel: Record<string, string> = {
    command: t("cards.approval.kindCommand"),
    "file-change": t("cards.approval.kindFileChange"),
    "file-read": t("cards.approval.kindFileRead"),
    permission: t("cards.approval.kindPermission"),
    "mcp-elicitation": t("cards.approval.kindMcp"),
  };
  const statusLabel = pending
    ? t("cards.status.waiting")
    : status === "expired"
      ? t("cards.status.expired")
      : status === "cancelled" || decided === "cancel"
        ? t("cards.status.cancelled")
        : status === "unavailable"
          ? t("cards.status.unavailable")
          : decided === "decline"
            ? t("cards.status.denied")
            : decided
              ? t("cards.status.allowed")
              : t("cards.status.resolved");
  const act = (decision: ApprovalDecision) => response.send(() => respondRequest(threadId, request?.id ?? item.requestId, decision));
  const saveRule = async (payload: ApprovalRulePayload) => {
    const current = useApp.getState().settings?.rules ?? { alwaysAsk: [], allowWithoutAsking: [] };
    const next = payload.policy === "allow"
      ? {
          ...current,
          allowWithoutAsking: current.allowWithoutAsking.includes(payload.pattern)
            ? current.allowWithoutAsking
            : [...current.allowWithoutAsking, payload.pattern],
        }
      : {
          ...current,
          alwaysAsk: current.alwaysAsk.includes(payload.pattern)
            ? current.alwaysAsk
            : [...current.alwaysAsk, payload.pattern],
        };
    await saveSettings({ rules: next });
    toast(payload.policy === "allow" ? t("cards.approval.savedAlwaysRule") : t("cards.approval.savedNeverRule"));
  };
  const body = (
    <div className="rounded-[13px] bg-card-inner px-3.5 py-3">
      <div className="text-[14px]">{item.title || kindLabel[item.requestKind] || t("cards.approval.fallbackTitle")}</div>
      {item.reason && <div className="mt-1 text-[13px] text-muted">{item.reason}</div>}
      {item.prompt && <pre className="mt-2.5 max-h-48 overflow-auto rounded-lg bg-active px-3 py-2 font-mono text-[12px] whitespace-pre-wrap" style={item.requestKind === "command" && item.nativeItemRef?.driver === "antigravity" ? { overflowWrap: "anywhere" } : undefined}>{item.prompt}</pre>}
    </div>
  );
  if (!pending) {
    const receipt = approvalReceiptFromItem(item, request);
    const summary = status === "resolved" && !decided
      ? t("cards.approval.resolvedSummary", { target: item.title || kindLabel[item.requestKind] || t("cards.approval.fallbackAction") })
      : undefined;
    return (
      <RequestReceipt kind="approval" receipt={receipt} summary={summary} statusLabel={statusLabel}>
        {body}
      </RequestReceipt>
    );
  }
  return (
    <CardShell>
      <RequestSeal kind="approval" status={statusLabel} className="mb-1" />
      <CardHeader icon={<ShieldAlert size={14} />} title={t("cards.approval.header")} />
      {body}
      <div className="flex flex-wrap items-start gap-2 px-1.5 pt-2 pb-1" data-approval-actions="">
        {options.map((option, index) => <div key={option.decision} className={clsx("min-w-0", option.decision === "decline" && "ml-auto")}>
          <Pill onClick={() => act(option.decision)} disabled={response.disabled} variant={index === 0 ? "primary" : option.decision === "decline" || option.decision === "cancel" ? "ghost" : "soft"}>
            {option.label}
          </Pill>
          {option.warning && <div className="mt-1 max-w-48 text-[12px] text-muted">{option.warning}</div>}
        </div>)}
        <RuleActionMenu
          requestKind={item.requestKind}
          title={item.title}
          prompt={item.prompt}
          requestId={request?.id ?? item.requestId}
          botSlug={botSlug}
          disabled={response.disabled}
          onSaveRule={saveRule}
        />
      </div>
      <ResponseFeedback pending={pending} state={response.state} />
    </CardShell>
  );
}

// ---------- question ----------
type QuestionProps = { entry: Extract<Entry, { kind: "question" }>; threadId: string };
export function QuestionCard({ readOnly, ...props }: QuestionProps & { readOnly?: boolean }) {
  const { item, request } = props.entry;
  const key = `${props.threadId}:${item.id}:${item.requestId}`;
  // Only a genuinely expired card in a writable conversation keeps its options: each one becomes a new, quoted message.
  return !readOnly && canFollowUpExpired(item, request)
    ? <ExpiredQuestionCard key={key} {...props} />
    : <QuestionRequestCard key={key} {...props} />;
}

function ExpiredQuestionCard({ entry, threadId }: QuestionProps) {
  const t = useT();
  const { item } = entry;
  const all = useMemo(() => requestQuestions(item.questions), [item.questions]);
  // Free-text questions have nothing to pick here; they are still quoted in the follow-up.
  const questions = useMemo(() => all.filter((question) => question.options.length > 0), [all]);
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<QuestionAnswers>({});
  // Sending a follow-up never touches the composer draft; useWorkCommand keeps its own in-flight state.
  const followUp = useWorkCommand(item.id);
  const noteId = useId();
  const active = useApp((s) => {
    const shell = s.threads[threadId];
    return !!shell?.activeRunId || ["preparing", "starting", "running", "waiting"].includes((shell?.activityRunStatus ?? shell?.status) ?? "");
  });
  const activeStep = Math.min(step, questions.length - 1);
  const q = questions[activeStep];
  if (!q) return null;
  const multiple = questions.length > 1;
  const last = activeStep === questions.length - 1;
  const selection = answers[q.id];
  const picked = Array.isArray(selection) ? selection : typeof selection === "string" ? [selection] : [];
  const row = q.options.length <= 3 && q.options.every((option) => option.label.length <= 24);
  const notes = q.options.map((option) => option.description).filter(Boolean).join(" · ");
  // After a failed send only Retry stays: useWorkCommand would resend the first answer.
  const locked = followUp.disabled || followUp.state === "error";
  const send = (next: QuestionAnswers) => {
    const text = expiredQuestionMessage(all, next);
    if (text) void followUp.send(messageCommand(threadId, text, active));
  };
  const choose = (value: string) => {
    if (locked) return;
    if (!q.multiSelect) {
      const next = { ...answers, [q.id]: value };
      setAnswers(next);
      if (last) send(next);
      else setStep(activeStep + 1);
      return;
    }
    const values = picked.includes(value) ? picked.filter((pickedValue) => pickedValue !== value) : [...picked, value];
    setAnswers({ ...answers, [q.id]: values });
  };
  const confirmStep = () => {
    if (locked || !picked.length) return;
    if (last) send(answers);
    else setStep(activeStep + 1);
  };
  return (
    <section className="question-card question-card-expired fade-up" aria-label={t("cards.question.expiredLabel")} data-question-status="expired">
      <div className="question-card-header">
        <h3 className="question-card-title">{q.question}</h3>
      </div>
      <p className="question-terminal-status">{t("cards.status.expired")}</p>
      <p id={noteId} className="question-expired-note">{t("cards.question.expiredNote")}</p>
      {q.multiSelect && <p className="question-hint">{t("cards.question.multiSelectHint")}</p>}
      <div className="question-options" data-layout={row ? "row" : "stack"} data-checklist={q.multiSelect || undefined}>
        {q.options.map((option, index) => {
          const value = option.value ?? option.label;
          const chosen = picked.includes(value);
          return <button type="button" key={value} disabled={locked} aria-pressed={chosen} aria-describedby={noteId} onClick={() => choose(value)} className="question-option">
            <span className="question-option-badge">{q.multiSelect ? chosen && <Check size={14} strokeWidth={3} aria-hidden="true" /> : String.fromCharCode(65 + index)}</span>
            <span className="question-option-copy"><span className="question-option-label">{option.label}</span>{!row && option.description && <span className="question-option-description">{option.description}</span>}</span>
          </button>;
        })}
      </div>
      {row && notes && <p className="question-option-notes">{notes}</p>}
      {(multiple || q.multiSelect) && <div className="question-card-footer">
        {multiple && <div role="status" className="question-progress" aria-label={t("cards.question.stepAria", { current: activeStep + 1, total: questions.length })}><span className="question-step-label">{t("cards.question.stepProgress", { current: activeStep + 1, total: questions.length })}</span>{questions.map((question, index) => <span key={question.id} aria-hidden="true" className="question-progress-dot" data-active={index === activeStep} />)}</div>}
        <div className="question-navigation-actions">
          {activeStep > 0 && <Pill variant="soft" className="question-navigation" aria-describedby={noteId} disabled={locked} onClick={() => setStep(activeStep - 1)}>{t("common.back")}</Pill>}
          {q.multiSelect && <Pill className="question-navigation" aria-describedby={noteId} disabled={locked || !picked.length} onClick={confirmStep}>{last ? t("cards.question.sendAnswer") : t("common.next")}</Pill>}
        </div>
      </div>}
      {followUp.state !== "idle" && <p role={followUp.state === "error" ? "alert" : "status"} className={clsx("question-followup-status", followUp.state === "error" && "text-danger")}>
        {followUp.state === "error"
          ? <>{t("cards.question.sendAnswerError")} <button type="button" className="underline" onClick={followUp.retry}>{t("common.retry")}</button></>
          : followUp.state === "sending" ? t("cards.question.sendingAnswer") : t("cards.question.sentAsNewMessage")}
      </p>}
    </section>
  );
}

function QuestionRequestCard({ entry, threadId }: QuestionProps) {
  const t = useT();
  const { item, request } = entry;
  const questions = requestQuestions(item.questions);
  const draft = useMemo(() => questionDraft({ threadId, itemId: item.id, requestId: typeof item.requestId === "string" ? item.requestId : item.id }, questions), [threadId, item.id, item.requestId]);
  const { step, answers, custom, showCustom, response: responseState } = useSyncExternalStore(draft.subscribe, draft.getSnapshot, draft.getSnapshot);
  const [reviewStep, setReviewStep] = useState(0);
  const editor = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  // Dismiss resolves the runtime request, while cancelling the question item.
  const status = item.status === "cancelled" && request?.status === "resolved" ? "cancelled" : requestStatus(item, request);
  const pending = status === "pending";
  const resolved = status === "resolved";
  const response = { state: responseState, disabled: !pending || !draft.editable, send: draft.send };
  useEffect(() => { if (!pending) finishQuestionDraft(draft); }, [pending, draft]);
  const answered = questionAnswers(item, request);
  const activeStep = Math.min(pending ? step : resolved ? reviewStep : 0, questions.length - 1);
  const q = questions[activeStep];
  const bot = useApp((s) => Object.values(s.bots).find((b) => b.mainThreadId === threadId));
  if (!q) return null;
  const takeOver = pending && bot && /take over|sign in|log ?in|2fa|captcha|verify/i.test(`${q.header ?? ""} ${q.question}`);
  const canEdit = () => pending && !response.disabled && draft.editable && step === draft.getSnapshot().step;
  const submit = (next: QuestionAnswers) => {
    if (!canEdit()) return;
    if (step < questions.length - 1) {
      draft.advance({ fromStep: step, answers: next, question: q, nextQuestion: questions[step + 1] });
      return;
    }
    draft.setAnswers(next);
    void response.send(() => answerQuestion(threadId, request?.id ?? item.requestId, next));
  };
  const choose = (value: string) => {
    if (!canEdit()) return;
    const current = draft.getSnapshot().answers;
    const answer = current[q.id];
    const selected = Array.isArray(answer) ? answer : [];
    const nextValue = q.multiSelect
      ? selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value]
      : value;
    const next = { ...current, [q.id]: nextValue };
    draft.selectAnswers(next);
    if (!q.multiSelect) submit(next);
  };
  const selection = pending ? answers[q.id] : resolved ? answered[q.id] : undefined;
  const checklist = pending && q.multiSelect === true;
  const chosen = (value: string) => Array.isArray(selection) ? selection.includes(value) : !checklist && selection === value;
  const values = resolved ? Array.isArray(selection) ? selection : typeof selection === "string" ? [selection] : [] : [];
  const customValues = values.filter((value) => !q.options.some((option) => (option.value ?? option.label) === value));
  const customAnswer = showCustom ? customQuestionAnswer(q, custom) : null;
  const currentAnswer = customAnswer ?? (Array.isArray(selection) ? selection.length ? selection : null : typeof selection === "string" && selection.length ? selection : null);
  const submitCurrent = () => { if (currentAnswer !== null) submit({ ...draft.getSnapshot().answers, [q.id]: currentAnswer }); };
  const statusLabel = resolved
    ? t("cards.status.answered")
    : status === "expired"
      ? t("cards.status.expired")
      : status === "cancelled"
        ? t("cards.status.cancelled")
        : status === "unavailable"
          ? t("cards.status.unavailable")
          : t("cards.status.waiting");
  const customPlaceholder = t("cards.question.customPlaceholder");
  const customField = {
    ref: (element: HTMLInputElement | HTMLTextAreaElement | null) => { editor.current = element; },
    disabled: response.disabled, value: custom,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => draft.setCustom({ custom: event.target.value, question: q }),
    placeholder: customPlaceholder, "aria-label": customPlaceholder, className: "question-custom-editor",
  };
  const revealCustom = () => {
    if (!canEdit()) return;
    // Keep reveal and focus in this explicit tap, so mobile keyboards may open.
    flushSync(() => draft.showCustom());
    editor.current?.focus({ preventScroll: true });
  };
  const multiple = questions.length > 1;
  const showFooter = (multiple && (pending || resolved)) || (pending && q.multiSelect === true);
  const last = activeStep === questions.length - 1;
  const row = q.options.length <= 3 && q.options.every((option) => option.label.length <= 24);
  const notes = q.options.map((option) => option.description).filter(Boolean).join(" · ");
  const picked = checklist && Array.isArray(selection) ? selection.map((value) => q.options.find((option) => (option.value ?? option.label) === value)?.label ?? value) : [];

  const card = (
    <section className={clsx("question-card fade-up", resolved && "question-card-answered")} aria-label={resolved ? t("cards.question.answeredLabel") : t("cards.question.label")} data-question-status={status}>
      {pending && <RequestSeal kind="question" status={statusLabel} className="mb-2" />}
      <div className="question-card-header">
        <h3 className="question-card-title">{q.question}</h3>
        {pending && request?.responseCapability?.type === "message" && <button type="button" disabled={response.disabled} onClick={() => response.send(() => dismissQuestion(threadId, request.id), true)} className="question-dismiss" aria-label={t("common.dismiss")}><X size={18} /></button>}
      </div>
      {resolved && <span className="sr-only">{t("cards.status.answered")}</span>}
      {!pending && !resolved && <p className="question-terminal-status">{statusLabel}</p>}
      {pending && q.multiSelect && <p className="question-hint">{t("cards.question.multiSelectHint")}</p>}
      {takeOver && <div className="pb-2"><Pill onClick={() => openDialog({ kind: "computer", slug: bot.slug })} className="w-full"><Monitor size={14} /> {t("cards.question.takeOver")}</Pill></div>}
      {resolved && <div className="question-answer-summary"><span>{t("cards.question.yourAnswer")}</span><p>{values.map(value => q.options.find(option => (option.value ?? option.label) === value)?.label ?? value).join(", ")}</p></div>}
      {/* Short choices are small pills in a row, with what they mean in one quiet line underneath. */}
      <div className="question-options" data-layout={row ? "row" : "stack"} data-checklist={checklist || undefined}>
        {q.options.map((option, index) => {
          const value = option.value ?? option.label;
          if (resolved && !chosen(value)) return null;
          return <button type="button" key={value} disabled={response.disabled} aria-pressed={chosen(value)} onClick={() => choose(value)} className="question-option">
            <span className="question-option-badge">{checklist ? chosen(value) && <Check size={14} strokeWidth={3} aria-hidden="true" /> : String.fromCharCode(65 + index)}</span>
            <span className="question-option-copy"><span className="question-option-label">{option.label}</span>{!row && option.description && !resolved && <span className="question-option-description">{option.description}</span>}</span>
          </button>;
        })}
        {customValues.map((value, index) => <p key={index} className="question-custom-answer">{value}</p>)}
        {pending && q.allowCustomAnswer && (showCustom
          ? <form onSubmit={(event) => { event.preventDefault(); submitCurrent(); }} className="question-custom-form">
              {q.initialAnswer !== undefined ? <textarea {...customField} rows={4} /> : <input {...customField} />}
              {!showFooter && <Pill type="submit" disabled={currentAnswer === null || response.disabled}>{t("common.send")}</Pill>}
            </form>
          : <button type="button" disabled={response.disabled} onClick={revealCustom} className="question-custom-trigger">{t("cards.question.somethingElse")}</button>)}
      </div>
      {row && pending && notes && <p className="question-option-notes">{notes}</p>}
      {picked.length > 0 && <ul className="question-picked" aria-label={t("cards.question.pickedAria")}>{picked.map((label, index) => <li key={index}>{label}</li>)}</ul>}
      {showFooter && <div className="question-card-footer">
        {multiple && <div role="status" className="question-progress" aria-label={t("cards.question.stepAria", { current: activeStep + 1, total: questions.length })}><span className="question-step-label">{t("cards.question.stepProgress", { current: activeStep + 1, total: questions.length })}</span>{questions.map((question, index) => <span key={question.id} aria-hidden="true" className="question-progress-dot" data-active={index === activeStep} />)}</div>}
        <div className="question-navigation-actions">
          {pending && activeStep > 0 && <Pill variant="soft" className="question-navigation" disabled={response.disabled} onClick={() => draft.back({ question: q, previousQuestion: questions[step - 1] })}>{t("common.back")}</Pill>}
          {pending && <Pill className="question-navigation" disabled={response.disabled || currentAnswer === null} onClick={submitCurrent}>{last ? t("common.done") : t("common.next")}</Pill>}
          {resolved && <>
            <Pill variant="soft" className="question-navigation" disabled={activeStep === 0} onClick={() => setReviewStep(activeStep - 1)}>{t("common.back")}</Pill>
            <Pill className="question-navigation" disabled={last} onClick={() => setReviewStep(activeStep + 1)}>{t("common.next")}</Pill>
          </>}
        </div>
      </div>}
      <ResponseFeedback pending={pending} state={response.state} />
    </section>
  );

  if (resolved) {
    return (
      <RequestReceipt kind="question" receipt={questionReceiptFromItem(item, request)} statusLabel={statusLabel} ariaLabel={t("cards.question.answeredLabel")}>
        {card}
      </RequestReceipt>
    );
  }
  return card;
}

// ---------- secret ----------
type SecretProps = { entry: Extract<Entry, { kind: "secret" }>; threadId: string };
export function SecretCard(props: SecretProps) {
  return <SecretRequestCard key={`${props.threadId}:${props.entry.item.id}`} {...props} />;
}

function SecretRequestCard({ entry, threadId }: SecretProps) {
  const t = useT();
  const { item } = entry;
  const { multiple, inputs } = secretInputs(item);
  // Inputs stay uncontrolled so typed values never sit in React state. Each ref callback is
  // stable while typing and clears its detached node before effects run when another client
  // resolves the request or the card unmounts.
  const privateInputs = useRef(new Map<string, HTMLInputElement>());
  const attachers = useRef(new Map<string, (element: HTMLInputElement | null) => void>());
  const attachPrivateInput = (key: string) => {
    let attach = attachers.current.get(key);
    if (!attach) {
      attach = (element) => {
        const previous = privateInputs.current.get(key);
        if (previous && previous !== element) previous.value = "";
        if (element) privateInputs.current.set(key, element); else privateInputs.current.delete(key);
      };
      attachers.current.set(key, attach);
    }
    return attach;
  };
  const [filled, setFilled] = useState<ReadonlySet<string>>(new Set());
  const [shown, setShown] = useState<ReadonlySet<string>>(new Set());
  const status = secretStatus(item);
  const pending = status === "pending";
  const response = useRequestResponse(pending);
  // Clear private input as soon as the authoritative card closes, including
  // cancellation by another client while a save is still in flight.
  const clearPrivateInput = () => {
    for (const element of privateInputs.current.values()) element.value = "";
    setFilled(new Set());
    setShown(new Set());
  };
  useEffect(() => { if (!pending) clearPrivateInput(); }, [pending]);
  const save = (answer: string | Record<string, string> | null) => response.send(() => answerSecret(threadId, item.id, answer), clearPrivateInput);
  const submit = () => {
    if (!multiple) { const secret = privateInputs.current.get("")?.value; if (secret) void save(secret); return; }
    const values = Object.fromEntries(inputs.map((input) => [input.key, privateInputs.current.get(input.key)?.value.trim() ?? ""]));
    if (Object.values(values).every(Boolean)) void save(values);
  };
  const canSave = inputs.every((input) => filled.has(input.key));
  const toggle = (set: ReadonlySet<string>, key: string, on: boolean) => { const next = new Set(set); if (on) next.add(key); else next.delete(key); return next; };
  const link = pending ? secretLink(item) : null;
  const statusLabel = status === "saved"
    ? t("cards.status.savedSecurely")
    : status === "declined"
      ? t("cards.status.declined")
      : status === "cancelled"
        ? t("cards.status.cancelled")
        : status === "expired"
          ? t("cards.status.expired")
          : pending
            ? t("cards.status.waiting")
            : t("cards.status.unavailable");
  const field = (input: SecretInput) => {
    const visible = !input.secret || shown.has(input.key);
    return (
      <div key={input.key} className="flex min-w-0 flex-1 items-center gap-2">
        {input.secret && <Lock size={14} className="shrink-0 text-muted" />}
        <input ref={attachPrivateInput(input.key)} type={visible ? "text" : "password"} autoComplete="off" spellCheck={false} disabled={response.disabled}
          onChange={(e) => { const has = multiple ? e.target.value.trim().length > 0 : e.target.value.length > 0; setFilled((set) => toggle(set, input.key, has)); }}
          placeholder={input.placeholder} aria-label={input.label} className="min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-faint" />
        {input.secret && <button type="button" disabled={response.disabled} onClick={() => setShown((set) => toggle(set, input.key, !visible))} aria-label={visible ? t("cards.secret.hideField", { label: input.label }) : t("cards.secret.showField", { label: input.label })} className="-m-1.5 shrink-0 p-1.5 text-muted hover:text-fg disabled:opacity-40">
          {visible ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>}
      </div>
    );
  };
  if (!pending) {
    const receipt = secretReceiptFromItem(item);
    const summary = status === "saved" ? t("cards.secret.savedSummary", { label: item.label || t("cards.secret.fallbackTitle") }) : undefined;
    return (
      <RequestReceipt kind="secret" receipt={receipt} summary={summary} statusLabel={statusLabel}>
        <div className="rounded-[13px] bg-card-inner px-3 py-2.5">
          {item.reason && <div className="mb-2 text-[13px] text-muted">{item.reason}</div>}
          <div className="flex items-center gap-2 text-[13px] text-muted">
            {status === "saved" ? <><Check size={14} /> {t("cards.secret.savedPrivate")}</> : t("cards.secret.notShared")}
          </div>
        </div>
        <div className="px-2.5 pt-1.5 pb-0.5 text-[11.5px] text-faint">
          {t("cards.secret.storedNote")}
        </div>
      </RequestReceipt>
    );
  }
  return (
    <CardShell>
      <RequestSeal kind="secret" status={statusLabel} className="mb-1" />
      <CardHeader icon={<KeyRound size={14} />} title={item.label || t("cards.secret.fallbackTitle")} />
      <div className="rounded-[13px] bg-card-inner px-3 py-2.5">
        {item.reason && <div className="mb-2 text-[13px] text-muted">{item.reason}</div>}
        {link && (
          <div className="mb-2.5 flex min-w-0 flex-col items-start gap-1">
            <a href={link.href} target="_blank" rel="noopener noreferrer" className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-full bg-pill-soft px-3.5 text-[13px] font-medium text-fg hover:bg-active">
              <span className="truncate">{t("cards.secret.openHost", { host: link.host })}</span><ExternalLink size={13} className="shrink-0" />
            </a>
            {/* A link found in the reason is already shown there. */}
            {typeof item.url === "string" && <div className="font-mono text-[11.5px] break-all text-faint">{link.href}</div>}
          </div>
        )}
        <form onSubmit={(e) => { e.preventDefault(); submit(); }} className={multiple ? "flex flex-col gap-2" : "flex items-center gap-2"}>
          {multiple ? inputs.map((input) => (
            <div key={input.key} className="flex min-w-0 flex-col gap-1">
              <span aria-hidden="true" className="text-[12.5px] text-muted">{input.label}</span>
              <div className="flex min-w-0 items-center gap-2 rounded-[10px] bg-card px-2.5 py-1.5">{field(input)}</div>
            </div>
          )) : field(inputs[0])}
          <Pill type="submit" className={multiple ? "self-end" : undefined} disabled={!canSave || response.disabled}>{t("cards.secret.saveSecurely")}</Pill>
        </form>
      </div>
      <div className="px-2.5 pt-1.5 pb-0.5 text-[11.5px] text-faint">
        {t("cards.secret.storedNote")}
        <button disabled={response.disabled} onClick={() => save(null)} className="ml-2 underline hover:text-fg disabled:opacity-40">{t("cards.secret.decline")}</button>
      </div>
      <ResponseFeedback pending={pending} state={response.state} />
    </CardShell>
  );
}

// ---------- subagent ----------
export const SubagentCard = memo(function SubagentCard({ entry, bot, threadId }: { entry: Extract<Entry, { kind: "subagent" }>; bot: Bot; threadId: string }) {
  return <div className="subagent-card fade-up w-full max-w-[560px]"><SubagentRow bot={bot} parentThreadId={threadId} item={entry.item} /></div>;
}, (previous, next) => previous.entry.item === next.entry.item && previous.threadId === next.threadId && sameTaskBot(previous.bot, next.bot));

// ---------- file ----------
export function FileCard({ entry, bot, onOpen }: { entry: Extract<Entry, { kind: "file" }>; bot: Bot; onOpen: (path: string) => void }) {
  const t = useT();
  const name = entry.path.split("/").pop() ?? entry.path;
  return (
    <button onClick={() => onOpen(entry.path)} className="fade-up my-1 flex w-full max-w-[360px] items-center gap-3 rounded-2xl bg-card px-3 py-2.5 text-left hover:bg-active">
      <span className="grid size-9 place-items-center rounded-xl bg-card-inner text-muted">
        <FileText size={16} />
      </span>
      <span className="min-w-0">
        <span className="block truncate text-[14px]">{name}</span>
        <span className="block truncate text-[12px] text-muted">{t("chat.library.botLibrary", { bot: bot.name })}</span>
      </span>
    </button>
  );
}

// ---------- tool screenshot ----------
export function ToolImage({ entry, threadId, botName }: { entry: Extract<Entry, { kind: "image" }>; threadId: string; botName: string }) {
  const t = useT();
  // Only the active conversation can open its live browser. A saved screenshot still opens the original.
  const liveBot = useApp(s => {
    const bot = s.selected && s.bots[s.selected];
    if (!bot || s.settings?.desktop || s.threadData[threadId]?.stale) return null;
    return (s.selectedThreadId ?? botMainThreadKey(bot)) === threadId ? bot.slug : null;
  });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    assetSource(
      () => assetUrl({ _tag: "tool-output-image", threadId, itemId: entry.item.id, index: entry.index }),
      assetKey({ _tag: "tool-output-image", threadId, itemId: entry.item.id, index: entry.index }),
      { owner: `view:${threadId}` },
    ).then(setUrl).catch(() => setUrl(null));
  }, [threadId, entry.item.id, entry.index]);
  if (!url) return null;
  // Signed on every open: the URL behind the thumbnail may have expired, or be this device's copy.
  const openOriginal = () => {
    const tab = window.open("", "_blank");
    assetUrl({ _tag: "tool-output-image", threadId, itemId: entry.item.id, index: entry.index })
      .then((signed) => { if (!signed.startsWith("/t3/")) throw new Error("Invalid asset response"); if (tab) { tab.opener = null; tab.location.href = signed; } })
      .catch(() => tab?.close());
  };
  return (
    <CardShell className="max-w-[420px]">
      <CardHeader icon={<Monitor size={14} />} title={t("bots.tabs.computer")} status={liveBot ? (
        <button type="button" className="min-h-8 font-medium text-accent hover:underline"
          onClick={() => openDialog({ kind: "computer", slug: liveBot })}>{t("chat.openComputer")}</button>
      ) : t("common.done")} />
      {/* The picture may be this device's copy; the original opens from a URL signed now. */}
      <button type="button" aria-label={t("chat.screen.openAria", { bot: botName })} className="block w-full cursor-pointer overflow-hidden rounded-[13px] bg-card-inner p-0" onClick={openOriginal} onAuxClick={(event) => { if (event.button === 1) openOriginal(); }}>
        <img src={url} alt={t("chat.screen.alt", { bot: botName })} className="w-full" />
      </button>
    </CardShell>
  );
}

export function ErrorLine({ message, detail, link }: { message: string; detail?: string; link?: { href: string; label: string } }) {
  return <div className="fade-up my-1 max-w-[560px] rounded-2xl border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-[13px] text-danger [overflow-wrap:anywhere]">
    {message}
    {detail && <div className="mt-1 text-[12.5px] text-muted">{detail}</div>}
    {link && <a href={link.href} target="_blank" rel="noopener noreferrer" className="mt-1.5 inline-flex items-center gap-1 text-[12.5px] font-medium text-fg underline">{link.label}<ExternalLink size={12} /></a>}
  </div>;
}

export function useBotsByThread(threadId?: string | null) {
  const bots = useApp((s) => s.bots);
  const historical = useApp((s) => s.historicalBots);
  const machine = threadId ? threadTarget(threadId).environmentId ?? "local" : null;
  return useMemo(() => new Map([...Object.values(historical), ...Object.values(bots)].flatMap((b) => {
    const key = botMainThreadKey(b);
    if (!key || (machine && (threadTarget(key).environmentId ?? "local") !== machine)) return [];
    return [[b.mainThreadId!, b] as const];
  })), [bots, historical, machine]);
}

// ---------- page (html_render) ----------
// Live interactive inline sandboxed frame (width-breakpoint heights, LRU cache, 20k cap,
// live postMessage theme bridge) paired with HtmlRenderDialog (50–200% zoom reflow,
// 1144px / Wide toggle, Esc/Cmd+K forwarding, Download .html, Save PNG, strict CSP).

type PageEntry = Extract<Entry, { kind: "page" }>;
type PageLoad = { kind: "loading" } | { kind: "ready"; html: string; url: string } | { kind: "error" };

export function PageCard({ entry, threadId, onAsk }: { entry: PageEntry; threadId?: string; onAsk?: (text: string) => Promise<void> }) {
  return <PagePreview entry={entry} threadId={threadId} onAsk={onAsk} />;
}

function PagePreview({ entry, threadId, onAsk }: { entry: PageEntry; threadId?: string; onAsk?: (text: string) => Promise<void> }) {
  const t = useT();
  const [load, setLoad] = useState<PageLoad>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [updateError, setUpdateError] = useState(false);
  const [updated, setUpdated] = useState(false);
  const [viewerLoad, setViewerLoad] = useState<{ html: string; url: string } | null>(null);
  const [pending, setPending] = useState<{ html: string; url: string } | null>(null);
  const current = useRef<{ html: string; url: string } | null>(null);
  const isOpen = useRef(false);
  const [measuredHeight, setMeasuredHeight] = useState<number>(() => (Number.isFinite(entry.height) && entry.height > 0 ? entry.height : 480));
  const [full, setFull] = useState(false);
  const viewport = useVisualViewport(full);
  const opener = useRef<HTMLButtonElement>(null);
  const title = entry.title.trim() || t("chat.page.untitled");

  useEffect(() => {
    const controller = new AbortController();
    setUpdateError(false);
    if (!current.current) setLoad({ kind: "loading" });
    const read = async () => {
      try {
        const url = await assetUrl({ _tag: "attachment", attachmentId: entry.attachmentId, disposition: "inline" });
        if (controller.signal.aborted) return;
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error("Page unavailable");
        const html = await response.text();
        if (!controller.signal.aborted) {
          const next = { html, url };
          const hadPage = !!current.current;
          current.current = next;
          setLoad({ kind: "ready", ...next });
          if (hadPage) {
            setUpdated(true);
            // The parent can't see input inside the sandboxed frame, so an open viewer always asks before reloading.
            if (isOpen.current) setPending(next);
          }
        }
      } catch {
        if (!controller.signal.aborted) { if (current.current) setUpdateError(true); else setLoad({ kind: "error" }); }
      }
    };
    void read();
    return () => controller.abort();
  }, [entry.attachmentId, attempt]);

  useEffect(() => {
    if (!updated) return;
    const timer = window.setTimeout(() => setUpdated(false), 3000);
    return () => window.clearTimeout(timer);
  }, [updated, entry.attachmentId]);

  return (
    <div className="page-card fade-up">
      {load.kind === "ready" ? (
        <HtmlRenderFrame
          html={load.html}
          title={title}
          cacheKey={entry.attachmentId}
          heights={entry.heights}
          fallbackHeight={entry.height}
          onHeightChange={setMeasuredHeight}
          onCommandPalette={() => openDialog("search")}
          onExpand={() => {
            isOpen.current = true;
            setPending(null);
            setViewerLoad(current.current);
            setFull(true);
          }}
          expandRef={opener}
          expandLabel={t("chat.page.openAria", { title })}
          expandClassName="page-card-expand"
          viewportClassName="page-card-preview"
          className="m-0 rounded-none border-0"
        />
      ) : (
        <div className="page-card-placeholder">
          {load.kind === "error" ? (
            <div role="alert">
              <p>{t("chat.page.loadError")}</p>
              <button type="button" onClick={() => setAttempt((value) => value + 1)}>{t("common.retry")}</button>
            </div>
          ) : (
            <span role="status" aria-label={t("chat.page.loadingAria")}><Spinner /></span>
          )}
        </div>
      )}
      <span role="status" className="page-card-update">{updated ? t("chat.page.updated") : null}</span>
      {updateError && (
        <div role="alert" className="page-card-update-error">
          {t("chat.page.updateError")} <button onClick={() => setAttempt((value) => value + 1)}>{t("common.retry")}</button>
        </div>
      )}
      {full && viewerLoad && <LazyHtmlRenderDialog
        open
        onClose={() => { isOpen.current = false; setFull(false); }}
        html={viewerLoad.html}
        title={title}
        hasUpdate={Boolean(pending)}
        onReloadUpdate={pending ? () => { setViewerLoad(pending); setPending(null); } : undefined}
        onCommandPalette={() => openDialog("search")}
        initialHeight={measuredHeight}
        closeLabel={t("chat.page.closeAria")}
        updateClassName="page-viewer-update"
        returnFocusTo={opener}
        dialogStyle={viewport ? { height: viewport.height, top: viewport.top, bottom: "auto" } : undefined}
        footer={onAsk && threadId ? (
          <ResourceComposer
            title={title}
            draftKey={JSON.stringify([threadId, entry.artifactPath ?? entry.attachmentId])}
            onAsk={onAsk}
          />
        ) : undefined}
      />}
    </div>
  );
}
