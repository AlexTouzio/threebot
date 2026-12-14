import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import clsx from "clsx";
import { LoaderCircle, Pause, Play, Square, Volume2 } from "lucide-react";
import type { TtsController } from "../lib/tts";
import { stripMarkdownForSpeech } from "../lib/speechText";
import type { ReadAloudHighlight, ReadAloudPlayback } from "../lib/readAloud";
import { useT3Features } from "../lib/t3Extensions";
import { useT } from "../i18n";

export type ListenHighlight = {
  word: ReadAloudHighlight | null;
  paragraph: number;
  text: string;
};

export type ListenButtonProps = {
  /** Unique id for this reply so switching replies cancels the previous one cleanly. */
  replyId: string;
  /** Raw Markdown or plain text of the reply. */
  text: string;
  lang?: string;
  rate?: number;
  voice?: string;
  /** Injectable TTS controller (tests or explicit browser-TTS override). When omitted, prefers T3 native `readAloud.ts` with automatic browser fallback. */
  controller?: TtsController;
  /** Live word and paragraph highlight updates while reading aloud. */
  onHighlight?: (highlight: ListenHighlight | null) => void;
  /** Compact icon-only presentation suitable for reply action bars. */
  compact?: boolean;
  /** When true, render a disabled fallback button instead of hiding when speech is unavailable. */
  showUnsupported?: boolean;
  className?: string;
};

// Shared singleton coordinating `readAloud.ts` playback across all ListenButtons so
// clicking Listen on another reply immediately stops the active one.
type ReadAloudSnapshot = {
  activeId: string | null;
  status: "idle" | "loading" | "playing";
  engine: "t3" | "browser" | "none" | null;
  highlight: ListenHighlight | null;
};

const IDLE_READ_ALOUD: ReadAloudSnapshot = { activeId: null, status: "idle", engine: null, highlight: null };

let raSnapshot: ReadAloudSnapshot = IDLE_READ_ALOUD;
let raPlayback: ReadAloudPlayback | null = null;
let raToken = 0;
let raOnHighlight: ((highlight: ListenHighlight | null) => void) | null = null;
const raListeners = new Set<() => void>();

function emitReadAloud(next: ReadAloudSnapshot) {
  raSnapshot = next;
  for (const listener of raListeners) listener();
}

function subscribeReadAloud(listener: () => void) {
  raListeners.add(listener);
  return () => { raListeners.delete(listener); };
}

function getReadAloudSnapshot(): ReadAloudSnapshot {
  return raSnapshot;
}

function stopReadAloud(onlyIfReplyId?: string) {
  if (onlyIfReplyId !== undefined && raSnapshot.activeId !== onlyIfReplyId) return;
  raToken++;
  const active = raPlayback;
  raPlayback = null;
  const cb = raOnHighlight;
  raOnHighlight = null;
  active?.stop();
  cb?.(null);
  if (raSnapshot.activeId !== null || raSnapshot.status !== "idle") {
    emitReadAloud(IDLE_READ_ALOUD);
  }
}

async function startReadAloud(
  replyId: string,
  speakable: string,
  options: { lang?: string; voice?: string; onHighlight?: (highlight: ListenHighlight | null) => void },
) {
  stopReadAloud();
  const token = ++raToken;
  raOnHighlight = options.onHighlight ?? null;
  let currentWord: ReadAloudHighlight | null = null;
  let currentParagraph = -1;
  const pushHighlight = () => {
    if (token !== raToken) return;
    const next: ListenHighlight | null =
      currentWord || currentParagraph >= 0
        ? { word: currentWord, paragraph: currentParagraph, text: speakable }
        : null;
    raOnHighlight?.(next);
    emitReadAloud({ ...raSnapshot, highlight: next });
  };

  emitReadAloud({ activeId: replyId, status: "loading", engine: null, highlight: null });
  try {
    const { readAloud } = await import("../lib/readAloud");
    if (token !== raToken) return;
    const playback = await readAloud(speakable, {
      lang: options.lang,
      voice: options.voice,
      onWord: (word) => { currentWord = word; pushHighlight(); },
      onParagraph: (index) => { currentParagraph = index; pushHighlight(); },
    });
    if (token !== raToken) {
      playback.stop();
      return;
    }
    if (playback.engine === "none") {
      raOnHighlight?.(null);
      raOnHighlight = null;
      emitReadAloud(IDLE_READ_ALOUD);
      return;
    }
    raPlayback = playback;
    emitReadAloud({ activeId: replyId, status: "playing", engine: playback.engine, highlight: raSnapshot.highlight });
    await playback.done;
    if (token === raToken) {
      raPlayback = null;
      raOnHighlight?.(null);
      raOnHighlight = null;
      emitReadAloud(IDLE_READ_ALOUD);
    }
  } catch {
    if (token === raToken) {
      raPlayback = null;
      raOnHighlight?.(null);
      raOnHighlight = null;
      emitReadAloud(IDLE_READ_ALOUD);
    }
  }
}

function browserSpeechAvailable(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance === "function";
}

function ControlledListenButton({
  replyId,
  text,
  lang,
  rate,
  controller,
  compact = false,
  showUnsupported = false,
  className,
}: Required<Pick<ListenButtonProps, "replyId" | "text" | "controller">> & Pick<ListenButtonProps, "lang" | "rate" | "compact" | "showUnsupported" | "className">) {
  const t = useT();
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const speakable = useMemo(() => stripMarkdownForSpeech(text), [text]);

  useEffect(() => () => {
    controller.stop(replyId);
  }, [controller, replyId]);

  if (!speakable) return null;

  if (!snapshot.supported) {
    if (!showUnsupported) return null;
    return (
      <button
        type="button"
        disabled
        aria-disabled="true"
        aria-label={t("chat.voice.listenUnavailable")}
        title={t("chat.voice.readAloudUnavailable")}
        className={clsx(
          "inline-flex h-7 items-center gap-1 rounded-full px-2 text-[12px] text-muted opacity-40",
          className,
        )}
      >
        <Volume2 size={14} aria-hidden="true" />
        {!compact && <span>{t("chat.voice.listen")}</span>}
      </button>
    );
  }

  const isActive = snapshot.activeId === replyId;
  const isPlaying = isActive && snapshot.status === "playing";
  const isPaused = isActive && snapshot.status === "paused";
  const primaryLabel = isPlaying ? t("chat.voice.pause") : isPaused ? t("chat.voice.resume") : t("chat.voice.listen");

  return (
    <span className={clsx("inline-flex items-center gap-1", className)} data-listen-state={isActive ? snapshot.status : "idle"}>
      <button
        type="button"
        onClick={() => controller.toggle(replyId, text, { lang, rate })}
        aria-label={primaryLabel}
        aria-pressed={isActive}
        title={primaryLabel}
        className={clsx(
          "inline-flex h-7 items-center gap-1 rounded-full px-2 text-[12px] transition-colors focus-visible:outline-2 focus-visible:outline-accent",
          isActive
            ? "bg-active text-fg hover:bg-hover"
            : "text-muted hover:bg-hover hover:text-fg",
        )}
      >
        {isPlaying ? (
          <Pause size={13} aria-hidden="true" />
        ) : isPaused ? (
          <Play size={13} aria-hidden="true" />
        ) : (
          <Volume2 size={14} aria-hidden="true" />
        )}
        {!compact && <span>{primaryLabel}</span>}
      </button>
      {isActive && (
        <button
          type="button"
          onClick={() => controller.stop(replyId)}
          aria-label={t("common.stop")}
          title={t("common.stop")}
          className="grid size-7 place-items-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent"
        >
          <Square size={11} aria-hidden="true" />
        </button>
      )}
    </span>
  );
}

/**
 * Per-reply Listen button: prefers T3 Code's native voice synthesis (`readAloud.ts` — ElevenLabs /
 * xAI / OpenRouter with live word & paragraph highlighting), automatically falling back to browser
 * `speechSynthesis` when T3 voice synthesis is unavailable.
 */
export function ListenButton({
  replyId,
  text,
  lang,
  rate,
  voice,
  controller,
  onHighlight,
  compact = false,
  showUnsupported = false,
  className,
}: ListenButtonProps) {
  if (controller) {
    return (
      <ControlledListenButton
        replyId={replyId}
        text={text}
        lang={lang}
        rate={rate}
        controller={controller}
        compact={compact}
        showUnsupported={showUnsupported}
        className={className}
      />
    );
  }
  return (
    <ReadAloudListenButton
      replyId={replyId}
      text={text}
      lang={lang}
      voice={voice}
      onHighlight={onHighlight}
      compact={compact}
      showUnsupported={showUnsupported}
      className={className}
    />
  );
}

function ReadAloudListenButton({
  replyId,
  text,
  lang,
  voice,
  onHighlight,
  compact = false,
  showUnsupported = false,
  className,
}: Omit<ListenButtonProps, "controller" | "rate">) {
  const t = useT();
  const { features } = useT3Features();
  const snapshot = useSyncExternalStore(subscribeReadAloud, getReadAloudSnapshot, getReadAloudSnapshot);
  const speakable = useMemo(() => stripMarkdownForSpeech(text), [text]);
  const highlightRef = useRef(onHighlight);
  highlightRef.current = onHighlight;

  useEffect(() => () => {
    stopReadAloud(replyId);
  }, [replyId]);

  if (!speakable) return null;

  const supported = browserSpeechAvailable() || features.readAloud === "supported";
  if (!supported) {
    if (!showUnsupported) return null;
    return (
      <button
        type="button"
        disabled
        aria-disabled="true"
        aria-label={t("chat.voice.listenUnavailable")}
        title={t("chat.voice.readAloudUnavailable")}
        className={clsx(
          "inline-flex h-7 items-center gap-1 rounded-full px-2 text-[12px] text-muted opacity-40",
          className,
        )}
      >
        <Volume2 size={14} aria-hidden="true" />
        {!compact && <span>{t("chat.voice.listen")}</span>}
      </button>
    );
  }

  const isActive = snapshot.activeId === replyId;
  const isLoading = isActive && snapshot.status === "loading";
  const isPlaying = isActive && snapshot.status === "playing";
  const primaryLabel = isLoading ? t("chat.voice.loadingAudio") : isPlaying ? t("common.stop") : t("chat.voice.listen");
  const activeWord = isActive && snapshot.highlight?.word
    ? snapshot.highlight.text.slice(snapshot.highlight.word.offset, snapshot.highlight.word.offset + snapshot.highlight.word.length)
    : null;

  const toggle = () => {
    if (isActive) {
      stopReadAloud(replyId);
    } else {
      void startReadAloud(replyId, speakable, {
        lang,
        voice,
        onHighlight: (hl) => highlightRef.current?.(hl),
      });
    }
  };

  return (
    <span
      className={clsx("inline-flex items-center gap-1", className)}
      data-listen-state={isActive ? snapshot.status : "idle"}
      data-listen-engine={isActive && snapshot.engine ? snapshot.engine : undefined}
    >
      <button
        type="button"
        onClick={toggle}
        aria-label={primaryLabel}
        aria-pressed={isActive}
        title={primaryLabel}
        className={clsx(
          "inline-flex h-7 items-center gap-1 rounded-full px-2 text-[12px] transition-colors focus-visible:outline-2 focus-visible:outline-accent",
          isActive
            ? "bg-active text-fg hover:bg-hover"
            : "text-muted hover:bg-hover hover:text-fg",
        )}
      >
        {isLoading ? (
          <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
        ) : isPlaying ? (
          <Square size={11} aria-hidden="true" />
        ) : (
          <Volume2 size={14} aria-hidden="true" />
        )}
        {!compact && <span>{primaryLabel}</span>}
      </button>
      {activeWord && (
        <span aria-hidden="true" data-speech-word className="max-w-[140px] truncate rounded-full bg-pill-soft px-2 py-0.5 text-[11px] font-medium text-fg">
          {activeWord}
        </span>
      )}
    </span>
  );
}
