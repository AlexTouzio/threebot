import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import { ArrowUp, AudioLines, Eraser, GraduationCap, MessageCircle, Mic, TriangleAlert, X } from "lucide-react";
import { PendingAttachments } from "./ChatAttachments";
import { ComposerActions, type ComposerAction } from "./ComposerActions";
import { useVoiceSettings } from "./voiceSettings";
import { requestMicrophone, readVoiceSettings, voiceLang } from "../lib/voiceChat";
import type { Recording } from "../lib/t3Speech";
import type { LiveDictation } from "../lib/cloudLive";
import { IconButton, Pill, Spinner } from "./ui";
import { useReportLocalActivity } from "./ActivityAvatar";
import { botProject, canStartFresh, setBotModel, setDetailsOpen, startSideChat, toast, useApp } from "../store";
import { dispatchThread } from "../lib/t3";
import { Outbox } from "./Outbox";
import { chatModelFrom } from "../lib/routines";
import { evaluateVisionGuard } from "../lib/visionGuard";
import { canStartSideChat, parseSideCommand } from "../lib/sideChats";
import type { Bot } from "../lib/types";
import { composerFocusBehavior, isClearCommand, listNewline, replaceText } from "../lib/chatBehavior";
import { useMobileChat } from "../lib/useMobileChat";
import { chatDraft } from "../lib/chatDrafts";
import { botMainThreadKey } from "../lib/botThreads";
import { citation, parseReply, replyLabel, replyText } from "../lib/reply";
import { messageCommand, useWorkCommand } from "../lib/runtimeApi";
import { StopAllButton, useThreadRunning } from "./RunControls";
import { WorkFeedback } from "./QueuedWork";
import { MentionMenu } from "./MentionMenu";
import { activeMentionQuery, mentionCaret, mentionEdit, mentionSuggestions, type MentionBot } from "../lib/mentionMenu";
import "../mobile-chat.css";
import { useT } from "../i18n";

function composerBlocked(el: HTMLTextAreaElement | null): boolean {
  if (!el || useApp.getState().dialog || el.closest("[inert]")) return true;
  for (const modal of el.ownerDocument.querySelectorAll('[data-bot-modal], [aria-modal="true"], dialog[open]')) {
    if (!modal.contains(el)) return true;
  }
  return false;
}

export function ChatComposer({ bot, threadId, citeTo, restoreTo, working, embedded, offline, inVoiceChat, onVoiceChat, availableBots }: { bot: Bot; threadId: string | null; citeTo?: { current: ((quote: string) => void) | null }; restoreTo?: { current: ((text: string) => boolean) | null }; working: boolean; embedded: boolean; offline: boolean; inVoiceChat: boolean; onVoiceChat: () => void; availableBots?: MentionBot[] }) {
  const t = useT();
  const draft = chatDraft(bot, threadId);
  const { text, attachments: atts, sending, failed, replyTo, fresh } = useSyncExternalStore(draft.subscribe, draft.getSnapshot, draft.getSnapshot);
  const { setText, setReply, setFresh } = draft;
  // A native picker may finish after the original draft has left the idle cache.
  const addFiles = (files: FileList | File[]) => chatDraft(bot, threadId).addFiles(files);
  useEffect(() => {
    const count = draft.takeInterruptedUploads();
    if (count) toast(t("rooms.composer.interruptedUploads", { count }));
  }, [draft, t]);
  const specialSend = useWorkCommand(`${threadId}:${text}:${atts.map(item => item.attachment.id).join(",")}`);
  const submitGoal = async () => {
    if (!threadId || sending || specialSend.disabled) return;
    const saved = draft.getSnapshot();
    if (saved.attachments.length || !/^\/goal(?:\s|$)/.test(saved.text.trim())) return;
    const command = messageCommand(threadId, saved.text.trim(), working, { attachments: [] });
    await specialSend.send(command, () => {
      const current = chatDraft(bot, threadId);
      if (current.getSnapshot().text === saved.text) current.setText("");
      if (current.getSnapshot().replyTo === saved.replyTo) current.setReply(null);
    });
  };
  const sideChatsOn = useApp((s) => !embedded && s.runtimeFeatures.sideChats && canStartSideChat(threadId ? s.threads[threadId] : null));
  const submitSide = async (prompt: string) => {
    if (!threadId) return;
    if (atts.length) return toast(t("chat.composer.sideChatNoAttachments"));
    const saved = text;
    setText("");
    if (!await startSideChat(bot, threadId, prompt)) {
      const current = chatDraft(bot, threadId);
      if (!current.getSnapshot().text) current.setText(saved);
    }
  };
  const side = embedded ? null : parseSideCommand(text);
  const freshOn = useApp((s) => !embedded && canStartFresh(threadId, s));
  const providers = useApp((s) => s.providers);
  const shell = useApp((s) => (threadId ? s.threads[threadId] : undefined));
  const project = useApp((s) => botProject(bot, s));
  const mainThread = threadId === botMainThreadKey(bot);
  const currentModel = mainThread
    ? chatModelFrom(bot, shell, project)
    : shell?.modelSelection ?? project?.defaultModelSelection ?? null;
  const visionGuard = useMemo(
    () => evaluateVisionGuard({ selection: currentModel, providers, attachments: atts }),
    [currentModel, providers, atts],
  );
  const visionKey = `${currentModel?.instanceId ?? ""}:${currentModel?.model ?? ""}:${atts.map((item) => item.attachment.id).join(",")}`;
  const [visionDismissedKey, setVisionDismissedKey] = useState<string | null>(null);
  const [switchingVisionModel, setSwitchingVisionModel] = useState(false);
  const showVisionWarning = visionGuard.shouldWarn && Boolean(visionGuard.warning) && visionDismissedKey !== visionKey;
  const switchVisionModel = async () => {
    const suggested = visionGuard.warning?.actions[0].suggestedModel;
    if (!suggested) {
      setDetailsOpen(true);
      return;
    }
    setSwitchingVisionModel(true);
    try {
      if (threadId && !mainThread) {
        await dispatchThread({ type: "thread.model-selection.set", threadId, modelSelection: suggested.selection });
      } else {
        await setBotModel(bot.slug, suggested.selection);
      }
      toast(`Switched to ${suggested.displayName}`);
    } catch (error) {
      toast(error instanceof Error ? error.message : "Couldn't switch model");
    } finally {
      setSwitchingVisionModel(false);
    }
  };
  const startFresh = () => { setFresh(true); ta.current?.focus({ preventScroll: true }); };
  const teachTask = () => {
    const cur = draft.getSnapshot().text.trim();
    if (!cur) setText(t("chat.composer.teachPrompt") + " ");
    requestAnimationFrame(() => {
      const el = ta.current;
      if (el) { el.focus({ preventScroll: true }); el.setSelectionRange(el.value.length, el.value.length); }
    });
  };
  const running = useThreadRunning(threadId, working);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  // The screen's own lines in the composer's menu; the files belong to the shared component.
  const composerActions: ComposerAction[] = [
    ...(threadId && !embedded && !inVoiceChat && !listening && !transcribing && !running && !text.trim() && !atts.length
      ? [{ key: "voice-chat", label: t("chat.voice.startCall"), icon: AudioLines, onSelect: onVoiceChat }] : []),
    ...(!embedded ? [{ key: "teach-task", label: t("chat.composer.teach"), icon: GraduationCap, onSelect: teachTask }] : []),
    ...(sideChatsOn ? [{ key: "side-chat", label: t("chat.composer.sideChat"), icon: MessageCircle, onSelect: () => void startSideChat(bot, threadId!) }] : []),
    ...(freshOn && !fresh ? [{ key: "start-fresh", label: t("chat.composer.startFresh"), icon: Eraser, onSelect: startFresh }] : []),
  ];
  const clearCommand = () => {
    if (!freshOn) return toast(embedded ? t("chat.composer.startFreshSideChatUnsupported") : t("chat.composer.startFreshNeedsNewerT3"));
    setText("");
    startFresh();
  };
  // Scheduling is explicit. Never replay a command or an answer to a possibly stale request.
  const canQueue = offline && threadId && !shell?.pendingRuntimeRequest && !text.trimStart().startsWith("/")
    && !sending && (text.trim() || atts.length > 0) && atts.every(item => item.state === "ready");
  const submit = () => {
    // Enter reaches this too, so the offline guard belongs here and not only on the Send button.
    if (offline) return;
    return !atts.length && isClearCommand(text) ? clearCommand() : side ? void submitSide(side.prompt) : /^\/goal(?:\s|$)/.test(text.trim()) && !atts.length ? void submitGoal() : draft.submit();
  };
  useReportLocalActivity(threadId, listening ? "listening" : atts.some(item => item.state === "uploading") ? "uploading" : sending ? "sending" : null);
  const settings = useVoiceSettings();
  const activeRec = useRef<any>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const mobile = useMobileChat();
  const focus = useMemo(() => composerFocusBehavior(mobile), [mobile]);
  // Mentions: `@` opens the list of visible Bots and picking one inserts plain text.
  const allBots = useApp((s) => s.bots);
  const mentionCandidates: MentionBot[] = useMemo(() => {
    if (availableBots) return availableBots;
    return Object.values(allBots).filter((candidate) => candidate.slug !== bot.slug);
  }, [availableBots, allBots, bot.slug]);
  const archived = useApp((s) => s.bots[bot.slug]?.mainThreadId !== bot.mainThreadId || (threadId ? !!s.threads[threadId]?.archivedAt : false));
  const isComposing = useRef(false);
  const composingData = useRef("");
  const mentionListId = useId();
  const [mention, setMention] = useState<{ start: number; query: string; index: number } | null>(null);
  /** The exact text the menu was dismissed for with Escape; cleared on the next edit. */
  const mentionDismissed = useRef<string | null>(null);
  const suggestions = useMemo(() => (mention ? mentionSuggestions(mention.query, mentionCandidates) : []), [mention, mentionCandidates]);

  const recomputeMention = useCallback((value: string, cursor: number | null) => {
    if (archived || cursor === null || value === mentionDismissed.current) {
      setMention(null);
      return;
    }
    const active = activeMentionQuery(value, cursor, mentionCandidates);
    if (!active) {
      setMention(null);
      return;
    }
    setMention((previous) => {
      const list = mentionSuggestions(active.query, mentionCandidates);
      const index = previous ? Math.min(previous.index, Math.max(0, list.length - 1)) : 0;
      return { start: active.start, query: active.query, index };
    });
  }, [archived, mentionCandidates]);

  const mentionCursor = (el: HTMLTextAreaElement, composing: boolean) =>
    mentionCaret(el.value, el.selectionStart, el.selectionEnd, composing ? composingData.current : null);

  const pickMention = useCallback((picked: MentionBot) => {
    const el = ta.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const cursor = mentionCursor(el, isComposing.current) ?? el.selectionStart;
    const edit = mentionEdit(el.value, cursor, picked);
    if (isComposing.current) {
      // Mobile soft keyboards keep an active IME composition for the word after `@`:
      // execCommand("insertText") can collide with the underlined composition and duplicate it.
      isComposing.current = false;
      composingData.current = "";
      el.setRangeText(edit.insert, edit.from, edit.to, "end");
      setText(el.value);
    } else {
      replaceText(el, edit, setText);
    }
    setMention(null);
  }, [setText]);
  const focusRef = useRef(focus);
  focusRef.current = focus;
  useEffect(() => {
    focus.onEntry(ta.current, { blocked: composerBlocked(ta.current) });
  }, [draft, focus]);
  const replying = !!replyTo;
  useEffect(() => {
    if (!citeTo) return;
    citeTo.current = (quote) => {
      const el = ta.current, insert = el && citation(el.value, quote);
      if (!el || !insert) return;
      // Like Reply, Cite is the explicit request for the keyboard; the quote lands at the end with the caret after it.
      focus.onPointerDown(el);
      el.focus({ preventScroll: true });
      replaceText(el, { from: el.value.length, to: el.value.length, insert }, setText);
    };
    return () => { citeTo.current = null; };
  }, [citeTo, focus, setText]);
  useEffect(() => {
    if (!restoreTo) return;
    // A reverted message comes back for one-click edit and resend, never over a draft.
    restoreTo.current = (restored) => {
      const el = ta.current;
      if (!el || !restored || el.value.trim() || draft.getSnapshot().attachments.length) return false;
      setText(restored);
      // Phones keep the keyboard down until the user taps, as everywhere else in the composer.
      if (!mobile) requestAnimationFrame(() => { if (composerBlocked(el)) return; el.focus({ preventScroll: true }); el.setSelectionRange(el.value.length, el.value.length); });
      return true;
    };
    return () => { restoreTo.current = null; };
  }, [restoreTo, draft, mobile, setText]);
  useEffect(() => {
    if (!replying || !ta.current || composerBlocked(ta.current)) return;
    // Choosing Reply is the explicit request for the keyboard.
    focusRef.current.onPointerDown(ta.current);
    ta.current.focus({ preventScroll: true });
  }, [replying]);
  useEffect(() => {
    const el = ta.current;
    if (el) {
      el.style.height = "0px";
      el.style.height = Math.min(el.scrollHeight, 120) + "px";
    }
  }, [text, draft]);

  const t3Voice = useApp((s) => s.runtimeFeatures.voiceTranscription);
  const starting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; activeRec.current?.abort?.(); activeRec.current = null; }; }, []);

  const dictate = async () => {
    if (transcribing || starting.current) return;
    if (listening && activeRec.current) {
      activeRec.current.stop?.();
      activeRec.current = null;
      setListening(false);
      return;
    }
    // Checking T3 and the microphone takes a moment; a second tap then must not start another recording.
    starting.current = true;
    try { await startDictation(); } finally { starting.current = false; }
  };

  const startDictation = async () => {
    const SR = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
    const currentLang = voiceLang(readVoiceSettings());
    let appendText = (base: string, spoken: string, _lang: string) => (base.trim() ? `${base.trimEnd()} ${spoken}` : spoken);
    const speechModules = await Promise.all([import("../lib/t3Speech"), import("../lib/cloudSpeech")]).catch(() => null);
    if (!mounted.current) return;
    if (speechModules) {
      const [{ appendDictation, dictationEngine, speechLanguage, speechProblem, speechStatus, transcribe }, { cloudTranscription, PROVIDER_LABELS, transcribeInCloud }] = speechModules;
      appendText = appendDictation;
      // A hosted model (OpenAI or Gemini), when chosen in Settings, wins over the browser and T3.
      const cloud = globalThis.MediaRecorder ? await cloudTranscription().catch(() => null) : null;
      if (cloud?.provider === "openai") return dictateLive(currentLang);
      if (cloud?.provider) return dictateRecorded(currentLang, (pcm) => transcribeInCloud(pcm, currentLang), `${PROVIDER_LABELS[cloud.provider]} couldn't transcribe that.`);
      const engine = dictationEngine({ browser: !!SR, t3: t3Voice && !!globalThis.MediaRecorder, preferT3: readVoiceSettings().t3 });
      if (!engine) return toast("Voice input isn't available in this browser");
      if (engine === "t3") {
        const language = speechLanguage(currentLang);
        const problem = await speechStatus().then((status) => speechProblem(status, language), () => "Couldn't reach T3 Code's transcription.");
        if (!problem) return dictateRecorded(currentLang, (pcm) => transcribe(pcm, language), "T3 Code couldn't transcribe that.");
        if (!SR) return toast(problem);
        toast(`${problem} Using the browser's voice input.`);
      }
    } else if (!SR) {
      return toast(navigator.onLine === false ? t("chat.needsConnection") : "Voice input isn't available right now.");
    }
    const problem = await requestMicrophone();
    if (problem) return toast(problem);
    if (!mounted.current) return;

    const rec = new SR();
    activeRec.current = rec;
    rec.continuous = false;
    rec.interimResults = true;
    rec.lang = currentLang;
    let accumulated = "";
    const baseText = draft.getSnapshot().text;
    let written = baseText;
    rec.onresult = (ev: any) => {
      // Typing or sending while listening wins: stop rather than overwrite the draft or refill it.
      if (draft.getSnapshot().text !== written) {
        if (activeRec.current === rec) activeRec.current = null;
        rec.abort?.();
        setListening(false);
        return;
      }
      const results = Array.from(ev.results ?? []);
      accumulated = results.map((result: any) => result[0]?.transcript || "").join(" ").trim();
      if (accumulated) {
        written = appendText(baseText, accumulated, currentLang);
        setText(written);
      }
    };
    rec.onerror = (ev: any) => {
      if (ev.error !== "no-speech" && ev.error !== "aborted") {
        toast(`Voice input error: ${ev.error}`);
      } else if (ev.error === "no-speech" && !accumulated) {
        toast(`Didn't hear anything (${currentLang})`);
      }
    };
    rec.onend = () => {
      if (activeRec.current === rec) activeRec.current = null;
      setListening(false);
    };
    setListening(true);
    try {
      rec.start();
    } catch (e: any) {
      setListening(false);
      activeRec.current = null;
      toast(`Could not start voice input: ${e?.message || e}`);
    }
  };

  /** Streams to OpenAI through the gateway; the text lands in the draft while you speak. */
  const dictateLive = async (currentLang: string) => {
    const problem = await requestMicrophone();
    if (problem) return toast(problem);
    const modules = await Promise.all([import("../lib/cloudLive"), import("../lib/t3Speech")]).catch(() => null);
    if (!mounted.current) return;
    if (!modules) return toast(navigator.onLine === false ? t("chat.needsConnection") : "Could not start voice input.");
    const [{ startLiveDictation }, { appendDictation }] = modules;
    const target = draft;
    const baseText = target.getSnapshot().text;
    let written = baseText;
    let session: LiveDictation | null = null;
    const handle = {
      // The second tap stops the microphone; the last phrase still arrives, so wait for it.
      stop: () => { setTranscribing(true); session?.stop(); },
      abort: () => session?.cancel(),
    };
    try {
      session = await startLiveDictation({
        lang: currentLang,
        onText: (spoken) => {
          // Typing or sending while dictating wins: stop rather than overwrite the draft.
          if (target.getSnapshot().text !== written) { session?.stop(); return; }
          written = appendDictation(baseText, spoken, currentLang);
          target.setText(written);
        },
        onError: (message) => toast(message),
        onLimit: () => toast("Dictation stopped after 5 minutes."),
        onEnd: () => {
          if (activeRec.current === handle) activeRec.current = null;
          if (mounted.current) { setListening(false); setTranscribing(false); }
        },
      });
    } catch (e: any) { return toast(`Could not start voice input: ${e?.message || e}`); }
    if (!mounted.current) return session.cancel();
    activeRec.current = handle;
    setListening(true);
  };

  /** Records until the second tap, then T3 Code or a hosted model transcribes it and the text joins the draft. */
  const dictateRecorded = async (currentLang: string, transcribeRecording: (pcm: Float32Array) => Promise<string>, failure: string) => {
    const problem = await requestMicrophone();
    if (problem) return toast(problem);
    const speechMod = await import("../lib/t3Speech").catch(() => null);
    if (!mounted.current) return;
    if (!speechMod) return toast(navigator.onLine === false ? t("chat.needsConnection") : "Could not start voice input.");
    const { appendDictation, SPEECH_SAMPLE_RATE, startRecording } = speechMod;
    const target = draft;
    let finished = false;
    const finish = async () => {
      if (finished) return;
      finished = true;
      if (activeRec.current === handle) activeRec.current = null;
      setListening(false);
      setTranscribing(true);
      try {
        const pcm = await recording!.stop();
        if (pcm.length < SPEECH_SAMPLE_RATE / 4) return toast(`Didn't hear anything (${currentLang})`);
        const spoken = await transcribeRecording(pcm);
        if (!spoken) return toast(`Didn't hear anything (${currentLang})`);
        target.setText(appendDictation(target.getSnapshot().text, spoken, currentLang));
      } catch (e: any) {
        toast(e?.message || failure);
      } finally { setTranscribing(false); }
    };
    const handle = { stop: () => void finish(), abort: () => { finished = true; recording?.cancel(); } };
    let recording: Recording | null = null;
    try { recording = await startRecording(() => void finish()); }
    catch (e: any) { return toast(`Could not start voice input: ${e?.message || e}`); }
    if (!mounted.current) return recording.cancel();
    activeRec.current = handle;
    setListening(true);
  };

  return (
    <div className="chat-composer shrink-0 px-5 pb-5">
      <div
        className="composer-content mx-auto w-full max-w-[820px]"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
        }}
      >
        <div ref={shellRef} className="composer-shell relative rounded-[22px] border border-line bg-elevated focus-within:border-line-strong">
          {mention && !archived && suggestions.length > 0 && (
            <MentionMenu
              id={mentionListId}
              bots={suggestions}
              query={mention.query}
              activeIndex={mention.index}
              onPick={pickMention}
              onHover={(index) => setMention((current) => current ? { ...current, index } : null)}
            />
          )}
          <div className="px-3"><WorkFeedback action={specialSend} /></div>
          {threadId && <Outbox threadId={threadId} offline={offline} />}
          {sending && <p role="status" className="px-3 text-[12px] text-muted">{t("chat.composer.sending")}</p>}
          {failed.map((message) => (
            <div key={message.id} role="group" aria-label={t("chat.composer.unsentGroupAria")} className="min-w-0 border-b border-line px-3 py-2 text-[12.5px]">
              <p className="text-danger">{t("chat.composer.deliveryNotConfirmed")}</p>
              <p className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words">{parseReply(message.text).text}</p>
              {message.attachments.map((attachment) => <p key={attachment.id} className="truncate">{attachment.name}</p>)}
              <div className="flex flex-wrap gap-3 pt-1">
                <button disabled={sending} onClick={() => draft.retry(message.id)} aria-label={t("chat.composer.retryMessageAria")} className="hover:underline disabled:opacity-50">{t("common.retry")}</button>
                <button disabled={sending || !!text || atts.length > 0} onClick={() => draft.restore(message.id)} aria-label={t("chat.composer.editMessageAria")} className="hover:underline disabled:opacity-50">{(text || atts.length > 0) ? t("chat.composer.editClearDraftFirst") : t("common.edit")}</button>
                <button onClick={() => draft.discard(message.id)} aria-label={t("chat.composer.discardMessageAria")} className="text-muted hover:underline">{t("common.discard")}</button>
              </div>
            </div>
          ))}
          {showVisionWarning && visionGuard.warning && (
            <div
              role="status"
              data-vision-guard-banner=""
              className="mx-3 mt-2.5 flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12.5px] text-fg"
            >
              <TriangleAlert size={14} aria-hidden="true" className="shrink-0 text-amber-500" />
              <div className="min-w-0 flex-1">
                <div className="font-medium">{visionGuard.warning.title}</div>
                <div className="text-[12px] text-muted">{visionGuard.warning.message}</div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <Pill
                  variant="soft"
                  disabled={switchingVisionModel}
                  onClick={() => void switchVisionModel()}
                  className="h-7 px-2.5 text-[12px]"
                >
                  {switchingVisionModel ? "Switching…" : visionGuard.warning.actions[0].label}
                </Pill>
                <button
                  type="button"
                  disabled={offline || sending || atts.some((item) => item.state !== "ready")}
                  onClick={() => {
                    setVisionDismissedKey(visionKey);
                    submit();
                  }}
                  className="h-7 rounded-full px-2.5 text-[12px] font-medium text-muted hover:bg-hover hover:text-fg disabled:opacity-40"
                >
                  {visionGuard.warning.actions[1].label}
                </button>
              </div>
            </div>
          )}
          <PendingAttachments items={atts} onRemove={draft.removeAttachment} onRetry={draft.retryAttachment} onAnnotate={draft.replaceAttachment} />
          {fresh && freshOn && <div className="composer-reply composer-fresh" role="status"><span>{t("chat.composer.startFreshNotice", { bot: bot.name })}</span><button type="button" aria-label={t("chat.composer.keepCurrentSession")} title={t("chat.composer.keepCurrentSession")} onClick={() => setFresh(false)}><X size={16} aria-hidden="true" /></button></div>}
          {replyTo && <div className="composer-reply"><span title={replyText(replyTo)}>{replyLabel(replyText(replyTo))}</span><button type="button" aria-label={t("chat.composer.cancelReply")} onClick={() => setReply(null)}><X size={16} aria-hidden="true" /></button></div>}
          {offline && (
            <div className="composer-offline flex flex-wrap items-center justify-between gap-x-2 px-3 pt-1.5 text-[11.5px] text-muted">
              <span>{t("chat.composer.offlineDraftNotice")}</span>
              {canQueue && <button type="button" className="min-h-8 font-medium text-fg underline" onClick={() => draft.submit({ asMessage: true })}>{t("chat.outbox.queue")}</button>}
            </div>
          )}
          <div className="composer-controls flex items-end gap-1.5 p-1.5" data-expanded={replying}>
            <ComposerActions mobile={mobile} onFiles={addFiles} actions={composerActions} resetKey={`${bot.slug}:${threadId ?? ""}`} />
            <textarea
              ref={ta}
              readOnly={mobile}
              enterKeyHint={mobile ? "enter" : undefined}
              aria-autocomplete="list"
              aria-controls={mention && suggestions.length > 0 ? mentionListId : undefined}
              aria-expanded={mention && suggestions.length > 0 ? true : undefined}
              aria-activedescendant={mention && suggestions.length > 0 ? `${mentionListId}-opt-${mention.index}` : undefined}
              onPointerDown={(e) => focus.onPointerDown(e.currentTarget)}
              onPointerCancel={(e) => focus.onPointerCancel(e.currentTarget)}
              onClick={(e) => focus.onClick(e.currentTarget)}
              onFocus={(e) => focus.onFocus(e.currentTarget)}
              onBlur={(e) => {
                focus.onBlur(e.currentTarget);
                setMention(null);
              }}
              value={text}
              rows={1}
              onCompositionStart={() => {
                isComposing.current = true;
                composingData.current = "";
              }}
              onCompositionUpdate={(e) => {
                composingData.current = e.data ?? "";
                const target = e.currentTarget;
                recomputeMention(target.value, mentionCursor(target, true));
              }}
              onCompositionEnd={(e) => {
                isComposing.current = false;
                composingData.current = "";
                recomputeMention(e.currentTarget.value, mentionCursor(e.currentTarget, false));
              }}
              onSelect={(e) => recomputeMention(e.currentTarget.value, mentionCursor(e.currentTarget, isComposing.current))}
              onChange={(e) => {
                const target = e.currentTarget;
                // Typing ends the Escape dismissal.
                mentionDismissed.current = null;
                setText(target.value);
                recomputeMention(target.value, mentionCursor(target, isComposing.current));
              }}
              onPaste={(e) => {
                const files = Array.from(e.clipboardData.files);
                if (files.length) {
                  e.preventDefault();
                  addFiles(files);
                }
              }}
              onKeyDown={(e) => {
                // Keys typed into an IME composition belong to the IME, not to sending or the menu.
                if (isComposing.current || e.nativeEvent.isComposing) return;
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  submit();
                  return;
                }
                if (mention && suggestions.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setMention((current) => current ? { ...current, index: (current.index + 1) % suggestions.length } : null);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setMention((current) => current ? { ...current, index: (current.index - 1 + suggestions.length) % suggestions.length } : null);
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    const picked = suggestions[mention.index];
                    if (picked) pickMention(picked);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    mentionDismissed.current = e.currentTarget.value;
                    setMention(null);
                    return;
                  }
                }
                // A new line in a list item continues the list: Shift+Enter on desktop, Enter on mobile.
                if (e.key === "Enter" && (mobile || e.shiftKey)) {
                  const el = e.currentTarget;
                  const edit = listNewline(el.value, el.selectionStart, el.selectionEnd);
                  if (edit) {
                    e.preventDefault();
                    replaceText(el, edit, setText);
                    return;
                  }
                }
                if (!mobile && e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  submit();
                }
              }}
              placeholder={embedded ? t("chat.composer.sidePlaceholder") : t("chat.composer.placeholder", { bot: bot.name })}
              className="scroll-thin max-h-[120px] min-h-9 min-w-0 flex-1 resize-none bg-transparent px-1.5 py-[7px] text-[14px] leading-[22px] outline-none placeholder:text-faint"
            />
            {!inVoiceChat && <IconButton onClick={dictate} aria-pressed={listening} aria-busy={transcribing} disabled={transcribing} className={clsx("composer-dictate size-9", listening ? "bg-danger text-white hover:bg-danger hover:text-white animate-pulse" : "bg-hover text-muted")} title={transcribing ? t("chat.voice.transcribing") : t("chat.voice.startInput")} aria-label={transcribing ? "Transcribing" : t("chat.voice.startInputWithLang", { lang: voiceLang(settings) })}>
              {transcribing ? <Spinner /> : <Mic size={16} />}
            </IconButton>}
            {threadId && running && <StopAllButton threadId={threadId} working={working} />}
            {(text.trim() || atts.length > 0) && <IconButton onClick={submit} disabled={offline || sending || specialSend.disabled || atts.some((item) => item.state !== "ready")} className="size-9 bg-pill text-pill-fg hover:bg-pill hover:text-pill-fg hover:opacity-90" title={offline ? t("chat.composer.sendOfflineTooltip") : t("common.send")}>
              <ArrowUp size={17} />
            </IconButton>}
          </div>
        </div>
      </div>
    </div>
  );
}
