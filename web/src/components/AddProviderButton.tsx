// "+ Add provider": sign in to an AI account from the browser, through T3 Code's `provider.auth.*`
// (per provider instance on T3 Code 0.1.15+, the older session/step shape before). On a T3 Code without
// sign-in, or one that can't sign in to this provider, it shows the commands to run instead.
// `ProviderConnect` is the one-provider card the first-run wizard uses too.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Check, ChevronDown, ChevronRight, Copy, ExternalLink, Plus } from "lucide-react";
import { Modal, Pill, Spinner } from "./ui";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { useApp } from "../store";
import { useT } from "../i18n";
import { copyText } from "../lib/t3";
import { FEATURED_ACCOUNTS, OTHER_ACCOUNTS, type AccountProvider } from "../lib/firstRun";
import { t3Extensions, watchProviderAuth, type ProviderAuthSession, type ProviderAuthStep, type ProviderCliFallback } from "../lib/t3Extensions";
import type { Provider } from "../lib/types";

type CardState =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "session"; session: ProviderAuthSession }
  | { kind: "fallback"; fallback: ProviderCliFallback; forProvider: boolean }
  | { kind: "error"; message: string };

const inputClass = "min-w-0 flex-1 rounded-lg border border-line bg-transparent px-2 text-[13px] outline-none focus:border-line-strong";

/** T3's credentials step: one input per field it names, sent together. */
function CredentialsForm({ step, onSubmit }: { step: Extract<ProviderAuthStep, { kind: "credentials" }>; onSubmit: (values: Record<string, string>) => void }) {
  const t = useT();
  const [values, setValues] = useState<Record<string, string>>({});
  const filled = step.fields.some((field) => values[field.name]?.trim());
  return (
    <form className="space-y-2" data-auth-step="credentials" onSubmit={(event) => { event.preventDefault(); if (filled) onSubmit(values); }}>
      {step.fields.map((field) => (
        <input key={field.name} type={field.secret ? "password" : "text"} autoComplete="off" aria-label={field.label} placeholder={field.label}
          value={values[field.name] ?? ""} onChange={(event) => setValues({ ...values, [field.name]: event.target.value })}
          className={clsx(inputClass, "block h-8 w-full")} />
      ))}
      <Pill type="submit" disabled={!filled}>{t("common.continue")}</Pill>
    </form>
  );
}

/** T3's terminal step: the CLI's transcript, and a line to send back (a pasted code, a choice, Enter). */
function TerminalStep({ step, onSend }: { step: Extract<ProviderAuthStep, { kind: "terminal" }>; onSend: (line: string) => Promise<void> }) {
  const t = useT();
  const [line, setLine] = useState("");
  const output = useRef<HTMLPreElement | null>(null);
  useEffect(() => { output.current?.scrollTo?.({ top: output.current.scrollHeight }); }, [step.output]);
  return (
    <div className="space-y-2" data-auth-step="terminal">
      <p className="text-[12.5px] text-muted">{t("providers.connect.terminalHint")}</p>
      <pre ref={output} className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-elevated/60 p-2 font-mono text-[11.5px] leading-snug">{step.output}</pre>
      {step.url && (
        <a href={step.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[13px] underline">
          {new URL(step.url).host}<ExternalLink size={12} aria-hidden="true" />
        </a>
      )}
      <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void onSend(line).then(() => setLine("")); }}>
        <input autoComplete="off" aria-label={t("providers.connect.terminalReply")} placeholder={t("providers.connect.terminalReply")} value={line}
          onChange={(event) => setLine(event.target.value)} className={inputClass} />
        <Pill type="submit">{t("common.send")}</Pill>
      </form>
    </div>
  );
}

const finished = (session: ProviderAuthSession) => session.status === "signed-in" || session.status === "failed" || session.status === "cancelled";

function CommandLine({ label, command }: { label: string; command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-2">
      <p className="text-[12px] text-muted">{label}</p>
      <div className="mt-1 flex items-center gap-2 rounded-lg border border-line bg-elevated/60 py-1 ps-2 pe-1">
        <code className="min-w-0 flex-1 truncate font-mono text-[12px]">{command}</code>
        <button type="button" aria-label={`Copy: ${command}`} className="grid size-7 shrink-0 place-items-center rounded-md text-muted hover:bg-hover hover:text-fg"
          onClick={() => void copyText(command).then(() => setCopied(true), () => {})}>
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        </button>
      </div>
    </div>
  );
}

function readySummary(matches: readonly Provider[]): string | null {
  if (matches.length === 0) return null;
  const email = matches.find((p) => p.auth?.email)?.auth?.email;
  if (email) return email;
  const label = matches.find((p) => p.auth?.label)?.auth?.label;
  if (label) return label;
  if (matches.length > 1) return `${matches.length} accounts`;
  const modelCount = matches[0].models?.length ?? 0;
  return modelCount > 0 ? `${modelCount} ${modelCount === 1 ? "model" : "models"}` : null;
}

/**
 * The T3 instance (account) a driver's card signs in to: one that still needs sign-in first, then any
 * enabled one, then the driver's default instance (T3 names it after the driver).
 */
export function signInInstanceFor(driver: string, providers: readonly Provider[]): string | undefined {
  const own = providers.filter((p) => p.driver === driver && p.instanceId);
  return (own.find((p) => p.enabled && p.status !== "ready") ?? own.find((p) => p.enabled) ?? own[0])?.instanceId;
}

function useProviderAccounts() {
  // The model list only contains ready accounts. Setup also needs each pending instance ID.
  return useApp((s) => s.allProviders?.length ? s.allProviders : s.providers);
}

/** One provider's connect card/row: start, follow T3's steps, end signed in (or with the CLI fallback). */
export function ProviderConnect({
  provider,
  instanceId,
  onConnected,
  alreadyConnected = false,
  compact = false,
  variant = "card",
  matchedProviders = [],
}: {
  provider: AccountProvider;
  /** The T3 provider instance (account) to sign in to. Without it, T3's default instance for the driver. */
  instanceId?: string;
  onConnected?: (provider: string) => void;
  alreadyConnected?: boolean;
  compact?: boolean;
  variant?: "card" | "row";
  matchedProviders?: readonly Provider[];
}) {
  const t = useT();
  const [state, setState] = useState<CardState>({ kind: "idle" });
  const [answer, setAnswer] = useState("");
  const stopWatching = useRef<(() => void) | null>(null);
  const announced = useRef(false);
  useEffect(() => () => stopWatching.current?.(), []);

  const show = (session: ProviderAuthSession) => {
    setState({ kind: "session", session });
    if (session.status === "signed-in" && !announced.current) { announced.current = true; onConnected?.(provider.id); }
    if (finished(session)) { stopWatching.current?.(); stopWatching.current = null; }
  };
  const run = async (work: () => Promise<{ session: ProviderAuthSession }>) => {
    try { show((await work()).session); setAnswer(""); }
    catch (error) { setState({ kind: "error", message: error instanceof Error ? error.message : "That didn't work. Try again." }); }
  };
  const start = async (methodId?: string) => {
    setState({ kind: "busy" });
    announced.current = false;
    try {
      const result = await t3Extensions.authStart(provider.id, { instanceId, methodId });
      if (!result.supported) { setState({ kind: "fallback", fallback: result.fallback, forProvider: result.reason === "provider" }); return; }
      show(result.session);
      if (!finished(result.session)) { stopWatching.current?.(); stopWatching.current = watchProviderAuth(result.session.id, show); }
    } catch (error) {
      setState({ kind: "error", message: error instanceof Error ? error.message : "Couldn't reach T3 Code." });
    }
  };

  /** T3 asks for consent first: reserve the tab now (browsers block opens after an await), accept, then load the page. */
  const openWithConsent = async (sessionId: string, url: string) => {
    const pending = window.open("", "_blank");
    if (pending) pending.opener = null;
    try {
      show((await t3Extensions.authConsent(sessionId)).session);
      if (pending) pending.location.href = url;
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch (error) {
      pending?.close();
      setState({ kind: "error", message: error instanceof Error && error.message ? error.message : t("providers.connect.openFailed") });
    }
  };

  const session = state.kind === "session" ? state.session : null;
  const step = session?.step ?? null;
  const methods = session?.methods ?? [];
  const signedIn = alreadyConnected || session?.status === "signed-in";
  const detail = readySummary(matchedProviders);

  return (
    <div
      className={clsx(
        "text-fg transition-colors",
        variant === "row"
          ? "px-4 py-3.5 hover:bg-hover/40"
          : clsx("rounded-2xl border bg-card p-3.5", signedIn ? "border-[color:var(--success,#3fa45b)]/55" : "border-line"),
      )}
      data-provider={provider.id}
    >
      <div className="flex items-center gap-3.5">
        <div
          className={clsx(
            "grid shrink-0 place-items-center rounded-xl border border-line bg-elevated text-fg",
            compact ? "size-8" : "size-9",
          )}
          data-provider-logo={provider.id}
          aria-hidden="true"
        >
          <ProviderInstanceIcon
            driver={provider.id}
            displayName={provider.name}
            className={compact ? "size-4" : "size-5"}
            iconClassName={compact ? "size-4" : "size-5"}
          />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-[14px] font-medium text-fg">{provider.name}</p>
          {!compact && <p className="mt-0.5 text-[12.5px] leading-snug text-muted">{provider.blurb}</p>}
        </div>
        {signedIn ? (
          <span
            className="inline-flex max-w-[220px] shrink-0 items-center gap-1.5 rounded-full bg-[color-mix(in_srgb,var(--success,#3fa45b)_14%,transparent)] px-2.5 py-1 text-[12px] font-medium text-success"
            role="status"
          >
            <Check size={13} className="shrink-0" aria-hidden="true" />
            <span className="truncate">{detail ? `Connected · ${detail}` : "Connected"}</span>
          </span>
        ) : state.kind === "idle" || state.kind === "error" || session?.status === "failed" || session?.status === "cancelled" ? (
          <Pill variant="soft" className="shrink-0" onClick={() => void start()} aria-label={`Connect ${provider.name}`}>
            {state.kind === "idle" ? "Connect" : "Try again"}
          </Pill>
        ) : state.kind === "busy" ? (
          <Spinner />
        ) : null}
      </div>

      {state.kind === "error" && <p className="mt-2 ps-12 text-[12.5px] text-danger" role="alert">{state.message}</p>}
      {session?.status === "failed" && <p className="mt-2 ps-12 text-[12.5px] text-danger" role="alert">{session.error ?? "The sign-in didn't finish."}</p>}
      {session && (session.status === "failed" || session.status === "cancelled") && methods.length > 1 && (
        <div className="mt-2 flex flex-wrap gap-1.5 ps-12" data-auth-methods="">
          {methods.map((method) => (
            <Pill key={method.id} variant="soft" onClick={() => void start(method.id)}>{t("providers.connect.signInWith", { method: method.name })}</Pill>
          ))}
        </div>
      )}

      {state.kind === "fallback" && (
        <div className="mt-2.5 ps-12" data-fallback="cli">
          <p className="text-[12.5px] text-muted">{state.forProvider ? t("providers.connect.manualForProvider") : "This T3 Code can't sign in from here yet."} {state.fallback.note}</p>
          {state.fallback.install && <CommandLine label="1. Install" command={state.fallback.install} />}
          {state.fallback.signIn && <CommandLine label="2. Sign in" command={state.fallback.signIn} />}
        </div>
      )}

      {session && !finished(session) && step && (
        <div className="mt-2.5 space-y-2 ps-12">
          {step.kind === "oauth" && (
            <>
              {step.consent ? (
                <button type="button" onClick={() => void openWithConsent(session.id, step.authorizationUrl)} className="inline-flex h-8 items-center gap-1.5 rounded-full bg-pill px-3.5 text-[13px] font-medium text-pill-fg hover:opacity-90">
                  Open the sign-in page<ExternalLink size={13} aria-hidden="true" />
                </button>
              ) : (
                <a href={step.authorizationUrl} target="_blank" rel="noopener noreferrer" className="inline-flex h-8 items-center gap-1.5 rounded-full bg-pill px-3.5 text-[13px] font-medium text-pill-fg hover:opacity-90">
                  Open the sign-in page<ExternalLink size={13} aria-hidden="true" />
                </a>
              )}
              {step.pasteCallback ? (
                <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void run(() => t3Extensions.authComplete(session.id, answer.trim())); }}>
                  <input aria-label="Address the sign-in page ended on" value={answer} onChange={(event) => setAnswer(event.target.value)} placeholder="Paste the address you ended on"
                    className={inputClass} />
                  <Pill type="submit" disabled={!answer.trim()}>Finish</Pill>
                </form>
              ) : step.auto ? (
                <p className="text-[12.5px] text-muted" role="status">{t("providers.connect.autoWaiting")}</p>
              ) : <Pill variant="soft" onClick={() => void run(() => t3Extensions.authComplete(session.id))}>I've signed in</Pill>}
            </>
          )}
          {step.kind === "device-code" && (
            <>
              <p className="text-[12.5px] text-muted">Open the page and enter this code:</p>
              <p className="font-mono text-[20px] tracking-widest" aria-label="Your code">{step.userCode}</p>
              <a href={step.verificationUri} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[13px] underline">{new URL(step.verificationUri).host}<ExternalLink size={12} aria-hidden="true" /></a>
              {step.auto
                ? <p className="text-[12.5px] text-muted" role="status">{t("providers.connect.autoWaiting")}</p>
                : <div><Pill variant="soft" onClick={() => void run(() => t3Extensions.authComplete(session.id))}>I've approved it</Pill></div>}
            </>
          )}
          {step.kind === "credentials" && <CredentialsForm key={JSON.stringify(step.fields)} step={step} onSubmit={(values) => void run(() => t3Extensions.authRespond(session.id, values))} />}
          {step.kind === "terminal" && <TerminalStep step={step} onSend={(line) => run(() => t3Extensions.authRespond(session.id, line))} />}
          {step.kind === "api-key" && (
            <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void run(() => t3Extensions.authRespond(session.id, answer)); }}>
              <input type="password" autoComplete="off" aria-label={step.label} value={answer} onChange={(event) => setAnswer(event.target.value)} placeholder={step.label}
                className="min-w-0 flex-1 rounded-lg border border-line bg-transparent px-2 text-[13px] outline-none focus:border-line-strong" />
              <Pill type="submit" disabled={!answer.trim()}>Save</Pill>
            </form>
          )}
          {step.kind === "progress" && <p className="flex items-center gap-2 text-[12.5px] text-muted" role="status"><Spinner size={12} />{step.message}</p>}
          <button type="button" className="text-[12px] text-muted underline" onClick={() => void run(() => t3Extensions.authCancel(session.id))}>Cancel</button>
        </div>
      )}
    </div>
  );
}

/** Claude and Codex up front, everything else folded under "Other accounts". */
export function ProviderAccountList({
  onConnected,
  connectedIds,
  variant = "card",
}: {
  onConnected?: (provider: string) => void;
  connectedIds?: ReadonlySet<string>;
  variant?: "card" | "grouped";
}) {
  const [others, setOthers] = useState(false);
  const storeProviders = useProviderAccounts();
  const readyByDriver = useMemo(() => {
    const map = new Map<string, Provider[]>();
    for (const p of storeProviders) {
      if (!p.enabled || p.status !== "ready") continue;
      for (const key of [p.driver, p.instanceId]) {
        if (!key) continue;
        const list = map.get(key) ?? [];
        if (!list.includes(p)) list.push(p);
        map.set(key, list);
      }
    }
    return map;
  }, [storeProviders]);

  const otherReadyCount = useMemo(
    () => OTHER_ACCOUNTS.filter((p) => connectedIds?.has(p.id) || (readyByDriver.get(p.id)?.length ?? 0) > 0).length,
    [connectedIds, readyByDriver],
  );

  if (variant === "grouped") {
    return (
      <div className="overflow-hidden rounded-2xl border border-line bg-card/70">
        <div className="divide-y divide-line">
          {FEATURED_ACCOUNTS.map((provider) => {
            const matched = readyByDriver.get(provider.id) ?? [];
            return (
              <ProviderConnect
                key={provider.id}
                provider={provider}
                instanceId={signInInstanceFor(provider.id, storeProviders)}
                variant="row"
                alreadyConnected={connectedIds?.has(provider.id) || matched.length > 0}
                matchedProviders={matched}
                onConnected={onConnected}
              />
            );
          })}
        </div>
        <div className="border-t border-line">
          <button
            type="button"
            aria-expanded={others}
            aria-label="Other accounts"
            onClick={() => setOthers(!others)}
            className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-[13px] font-medium text-muted transition-colors hover:bg-hover/40 hover:text-fg"
          >
            <span className="flex items-center gap-1.5">
              {others ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
              Other accounts
            </span>
            {otherReadyCount > 0 && (
              <span className="text-[12px] font-medium text-success">
                {otherReadyCount} connected
              </span>
            )}
          </button>
          {others && (
            <div className="divide-y divide-line border-t border-line">
              {OTHER_ACCOUNTS.map((provider) => {
                const matched = readyByDriver.get(provider.id) ?? [];
                return (
                  <ProviderConnect
                    key={provider.id}
                    provider={provider}
                    instanceId={signInInstanceFor(provider.id, storeProviders)}
                    variant="row"
                    alreadyConnected={connectedIds?.has(provider.id) || matched.length > 0}
                    matchedProviders={matched}
                    onConnected={onConnected}
                    compact
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      {FEATURED_ACCOUNTS.map((provider) => {
        const matched = readyByDriver.get(provider.id) ?? [];
        return (
          <ProviderConnect
            key={provider.id}
            provider={provider}
            instanceId={signInInstanceFor(provider.id, storeProviders)}
            alreadyConnected={connectedIds?.has(provider.id) || matched.length > 0}
            matchedProviders={matched}
            onConnected={onConnected}
          />
        );
      })}
      <button
        type="button"
        aria-expanded={others}
        aria-label="Other accounts"
        onClick={() => setOthers(!others)}
        className="flex items-center gap-1.5 pt-1 text-[13px] font-medium text-muted hover:text-fg"
      >
        {others ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
        <span>Other accounts</span>
        {otherReadyCount > 0 && <span className="ms-1 text-[12px] text-success">· {otherReadyCount} connected</span>}
      </button>
      {others && (
        <div className="space-y-2">
          {OTHER_ACCOUNTS.map((provider) => {
            const matched = readyByDriver.get(provider.id) ?? [];
            return (
              <ProviderConnect
                key={provider.id}
                provider={provider}
                instanceId={signInInstanceFor(provider.id, storeProviders)}
                alreadyConnected={connectedIds?.has(provider.id) || matched.length > 0}
                matchedProviders={matched}
                onConnected={onConnected}
                compact
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * The "+ Add provider" button for the model picker's footer. With `instanceId`, the dialog signs in to
 * that one T3 provider instance (an account the picker lists) instead of offering every provider.
 */
export function AddProviderButton({ className, onConnected, instanceId, label }: {
  className?: string;
  onConnected?: (provider: string) => void;
  instanceId?: string;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const providers = useProviderAccounts();
  const account = useMemo(() => {
    if (!instanceId) return null;
    const instance = providers.find((p) => p.instanceId === instanceId);
    const driver = instance?.driver ?? instanceId;
    const known = [...FEATURED_ACCOUNTS, ...OTHER_ACCOUNTS].find((p) => p.id === driver);
    const provider: AccountProvider = { id: driver, name: instance?.displayName || known?.name || driver, blurb: known?.blurb ?? "" };
    return { provider, instance };
  }, [instanceId, providers]);
  const connectedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const p of providers) {
      if (p.enabled && p.status === "ready") {
        if (p.driver) ids.add(p.driver);
        if (p.instanceId) ids.add(p.instanceId);
      }
    }
    return ids;
  }, [providers]);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={clsx("inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[13px] text-muted hover:bg-hover hover:text-fg", className)}>
        <Plus size={14} aria-hidden="true" />{label ?? "Add provider"}
      </button>
      {open && (
        <Modal onClose={() => setOpen(false)} title={label ?? "Add provider"} className="w-[460px]">
          <div className="dialog-body px-5 pb-5">
            {account ? (
              <ProviderConnect provider={account.provider} instanceId={instanceId} onConnected={onConnected}
                alreadyConnected={Boolean(account.instance?.enabled && account.instance.status === "ready")}
                matchedProviders={account.instance ? [account.instance] : []} />
            ) : <ProviderAccountList connectedIds={connectedIds} onConnected={onConnected} />}
          </div>
        </Modal>
      )}
    </>
  );
}
