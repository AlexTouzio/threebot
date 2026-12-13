// "Import from your existing agents": MCP servers your other agents use, their sessions (adopted as Bots
// with history intact), and OpenClaw / Hermes workspaces (Hermes: `~/.hermes` and each of its profiles).
// Everything is previewed first and imported only when picked. Tabs whose T3 feature is missing are left out.
//
// A workspace preview can run into the import limit, and then the limit is charged to whichever Bot was read
// first. So the preview says so, and the import re-reads only the Bots that were picked: what one of them
// spends is never taken from another. Nothing is created for a Bot with nothing to bring.
import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { AlertTriangle } from "lucide-react";
import { Modal, Pill, Spinner } from "./ui";
import { useT, type MessageKey, type TranslateFn } from "../i18n";
import {
  t3Extensions, useT3Features,
  type AgentMcpImportPlan, type AgentSession, type ImportedBotDraft, type ImportedBotResult, type ImportSkip,
  type NotImportedBotResult, type WorkspaceImportResult, type WorkspacePreview, type WorkspaceSource,
} from "../lib/t3Extensions";

type Tab = "mcp" | "sessions" | "openclaw" | "hermes";
const AGENTS: Record<string, string> = { claude: "Claude", codex: "Codex", cursor: "Cursor", grok: "Grok Build", opencode: "OpenCode" };
const agentName = (agent: string) => AGENTS[agent] ?? agent;
const PLACEHOLDERS: Record<WorkspaceSource, string> = { openclaw: "~/.openclaw/workspace", hermes: "~/.hermes" };
const SKIP_REASON_KEYS: Record<ImportSkip["reason"], MessageKey> = {
  link: "apps.importSkipLink", outside: "apps.importSkipOutside", "too-large": "apps.importSkipTooLarge",
  unsupported: "apps.importSkipUnsupported", limit: "apps.importSkipLimit", unreadable: "apps.importSkipUnreadable", secret: "apps.importSkipSecret",
};
const skipKey = (skip: ImportSkip) => `${skip.path}\u0000${skip.reason}`;

function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<{ value: T | null; error: string | null; loading: boolean }>({ value: null, error: null, loading: true });
  useEffect(() => {
    let live = true;
    setState({ value: null, error: null, loading: true });
    load().then((value) => { if (live) setState({ value, error: null, loading: false }); },
      (error: unknown) => { if (live) setState({ value: null, error: error instanceof Error ? error.message : "Couldn't load it.", loading: false }); });
    return () => { live = false; };
  }, deps);
  return state;
}

/** A pickable row. Only text goes in here: a control inside the label would be opened by the same click. */
function Check({ checked, onChange, children }: { checked: boolean; onChange: (checked: boolean) => void; children: ReactNode }) {
  return (
    <label className="flex items-start gap-2 rounded-xl border border-line p-2.5 hover:bg-hover">
      <input type="checkbox" className="mt-1" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span className="min-w-0 flex-1">{children}</span>
    </label>
  );
}
const toggle = (list: string[], key: string, on: boolean) => on ? [...new Set([...list, key])] : list.filter((item) => item !== key);

function McpTab({ onDone }: { onDone: (message: string) => void }) {
  const { value, error, loading } = useLoad(() => t3Extensions.agentMcpServers(), []);
  const [picked, setPicked] = useState<string[]>([]);
  const [values, setValues] = useState<Record<string, Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (loading) return <Spinner />;
  if (error) return <p className="text-[13px] text-danger" role="alert">{error}</p>;
  const servers: AgentMcpImportPlan[] = value?.servers ?? [];
  if (!servers.length) return <p className="text-[13px] text-muted">None of your agents has an MCP server T3 Code can bring over.</p>;
  const ready = picked.length > 0 && picked.every((key) => servers.find((plan) => plan.key === key)?.valuesToEnter.every((name) => values[key]?.[name]?.trim()));
  const run = async () => {
    setBusy(true); setFailure(null);
    try {
      const result = await t3Extensions.importAgentMcpServers(picked.map((key) => ({ key, values: values[key] ?? {} })));
      if (result.supported === false || !Array.isArray(result.saved)) {
        setFailure("This T3 Code version doesn't support importing MCP servers yet.");
        return;
      }
      onDone(`Imported ${result.saved.join(", ")}.`);
    } catch (problem) { setFailure(problem instanceof Error ? problem.message : "Couldn't import."); }
    finally { setBusy(false); }
  };
  return (
    <div className="space-y-2">
      {servers.map((plan) => (
        <Check key={plan.key} checked={picked.includes(plan.key)} onChange={(on) => setPicked(toggle(picked, plan.key, on))}>
          <span className="block text-[13.5px] font-medium">{plan.name}<span className="ms-2 text-[12px] font-normal text-muted">from {agentName(plan.agent)}</span></span>
          <span className="block truncate font-mono text-[11.5px] text-muted">{plan.transport === "stdio" ? [plan.command, ...(plan.args ?? [])].join(" ") : plan.url}</span>
          {plan.warnings.map((warning) => <span key={warning} className="mt-1 flex items-start gap-1 text-[12px] text-muted"><AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />{warning}</span>)}
          {picked.includes(plan.key) && plan.valuesToEnter.map((name) => (
            <input key={name} type="password" autoComplete="off" aria-label={`${name} for ${plan.name}`} placeholder={name} value={values[plan.key]?.[name] ?? ""}
              onChange={(event) => setValues({ ...values, [plan.key]: { ...values[plan.key], [name]: event.target.value } })}
              className="mt-1 w-full rounded-lg border border-line bg-transparent px-2 py-1 text-[13px]" />
          ))}
        </Check>
      ))}
      {failure && <p className="text-[13px] text-danger" role="alert">{failure}</p>}
      <div className="flex justify-end"><Pill disabled={!ready || busy} onClick={() => void run()}>{busy ? "Importing…" : "Import servers"}</Pill></div>
    </div>
  );
}

function SessionsTab({ onDone }: { onDone: (message: string) => void }) {
  const { value, error, loading } = useLoad(() => t3Extensions.agentSessions(), []);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (loading) return <p className="flex items-center gap-2 text-[13px] text-muted"><Spinner />Looking for sessions…</p>;
  if (error) return <p className="text-[13px] text-danger" role="alert">{error}</p>;
  const sessions: AgentSession[] = value?.sessions ?? [];
  if (!sessions.length) return <p className="text-[13px] text-muted">No Claude, Codex or OpenCode sessions found.</p>;
  const run = async () => {
    setBusy(true); setFailure(null);
    try {
      const result = await t3Extensions.importAgentSessions(picked);
      if (result.supported === false || !Array.isArray(result.bots)) {
        setFailure("This T3 Code version doesn't support importing agent sessions yet.");
        return;
      }
      onDone(`Adopted ${result.bots.length} session${result.bots.length === 1 ? "" : "s"} as Bots.`);
    }
    catch (problem) { setFailure(problem instanceof Error ? problem.message : "Couldn't import."); }
    finally { setBusy(false); }
  };
  return (
    <div className="space-y-2">
      {sessions.map((session) => (
        <Check key={session.id} checked={picked.includes(session.id)} onChange={(on) => setPicked(toggle(picked, session.id, on))}>
          <span className="block truncate text-[13.5px] font-medium">{session.title}</span>
          <span className="block truncate text-[12px] text-muted">{agentName(session.agent)} · {session.messageCount} messages{session.workspaceRoot ? ` · ${session.workspaceRoot}` : ""}</span>
        </Check>
      ))}
      {failure && <p className="text-[13px] text-danger" role="alert">{failure}</p>}
      <div className="flex justify-end"><Pill disabled={!picked.length || busy} onClick={() => void run()}>{busy ? "Importing…" : "Adopt as Bots"}</Pill></div>
    </div>
  );
}

/** The skipped files of one Bot or of the preview, with why each one was left out. */
function SkipList({ skipped, truncated }: { skipped: ImportSkip[]; truncated?: boolean }) {
  const t = useT();
  return (
    <div className="mt-1 min-w-0 space-y-0.5">
      <ul className="min-w-0">
        {skipped.map((skip) => (
          <li key={skipKey(skip)} className="min-w-0 [overflow-wrap:anywhere]">
            <span className="font-mono text-[11.5px]">{skip.path}</span> · {t(SKIP_REASON_KEYS[skip.reason])}
          </li>
        ))}
      </ul>
      {truncated && <p>{skipped.length > 0 ? t("apps.importSkippedTruncated", { count: skipped.length }) : t("apps.importSkippedTruncatedNone")}</p>}
    </div>
  );
}

const skipSummary = (t: TranslateFn, count: number, truncated?: boolean) =>
  truncated && count === 0
    ? t("apps.importSkippedTruncatedNone")
    : t(truncated ? "apps.importPreviewSkippedMore" : "apps.importPreviewSkipped", { count });

/** What a Bot in the preview would bring, in one line. */
function draftSummary(t: TranslateFn, bot: ImportedBotDraft) {
  return [
    bot.instructions ? t("apps.importInstructions") : t("apps.importNoInstructions"),
    t("apps.importMemoryCount", { count: bot.memory.length }),
    t("apps.importSkillCount", { count: bot.skills.length }),
    ...((bot.skillFiles ?? 0) > 0 ? [t("apps.importSkillFileCount", { count: bot.skillFiles ?? 0 })] : []),
  ].join(" · ");
}

/** What one imported Bot got, and how much of it was left out, with the reasons kept apart. */
function resultSummary(t: TranslateFn, bot: ImportedBotResult) {
  const others = Math.max(0, bot.skipped.length - bot.skippedMemory - bot.skippedSkills - (bot.skippedSkillFiles ?? 0));
  return [
    bot.instructions ? t("apps.importInstructionsImported") : t("apps.importNoInstructions"),
    t("apps.importMemoryImported", { count: bot.memory }),
    t("apps.importSkillsImported", { count: bot.skills }),
    ...((bot.skillFiles ?? 0) > 0 ? [t("apps.importSkillFilesImported", { count: bot.skillFiles ?? 0 })] : []),
    ...(bot.skippedSkills ? [t("apps.importSkillsSkipped", { count: bot.skippedSkills })] : []),
    ...((bot.skippedSkillFiles ?? 0) > 0 ? [t("apps.importSkillFilesSkipped", { count: bot.skippedSkillFiles ?? 0 })] : []),
    ...(bot.skippedMemory ? [t("apps.importMemorySkipped", { count: bot.skippedMemory })] : []),
    ...(others ? [t("apps.importFilesSkipped", { count: others })] : []),
  ].join(" · ");
}

const NOT_IMPORTED_REASONS: Record<NotImportedBotResult["reason"], MessageKey> = {
  limit: "apps.importNotImportedLimit", link: "apps.importNotImportedLink", empty: "apps.importNotImportedEmpty", "not-found": "apps.importNotImportedEmpty",
};

/** The skips no Bot section above already shows. */
function otherSkips(result: WorkspaceImportResult) {
  const shown = new Set([...result.imported, ...result.notImported].flatMap((bot) => bot.skipped.map(skipKey)));
  return result.skipped.filter((skip) => !shown.has(skipKey(skip)));
}

/** What the import did, Bot by Bot: what came over, what was left out and why, and what failed. */
function WorkspaceResult({ result, onClose }: { result: WorkspaceImportResult; onClose: () => void }) {
  const t = useT();
  const heading = useRef<HTMLHeadingElement>(null);
  // The Import button is gone with the picker; focus follows the result instead of falling to the page.
  useEffect(() => { heading.current?.focus(); }, []);
  const hasSkips = [...result.imported, ...result.notImported].some((bot) => bot.skipped.length) || result.skipped.length > 0;
  const title = !result.imported.length && !result.failed.length ? t("apps.importResultNone")
    : result.failed.length ? t("apps.importResultErrors")
      : hasSkips ? t("apps.importResultSkipped")
        : t("apps.importResultComplete");
  const counts = [
    t("apps.importBotsImported", { count: result.imported.length }),
    ...(result.notImported.length ? [t("apps.importBotsNotCreated", { count: result.notImported.length })] : []),
    ...(result.failed.length ? [t("apps.importBotsFailed", { count: result.failed.length })] : []),
  ].join(" · ");
  const other = otherSkips(result);
  return (
    <div className="min-w-0 space-y-2">
      <h3 ref={heading} tabIndex={-1} className="text-[14px] font-semibold outline-none">{title}</h3>
      {/* A failure is announced by its own alert below; this count isn't announced twice. */}
      <p className="text-[12.5px] text-muted" {...(result.failed.length ? {} : { role: "status" })}>{counts}</p>
      {result.imported.map((bot) => (
        <section key={bot.key} className="min-w-0 rounded-xl border border-line p-2.5">
          <h4 className="min-w-0 [overflow-wrap:anywhere] text-[13.5px] font-medium">{bot.name}</h4>
          <p className="text-[12px] text-muted [overflow-wrap:anywhere]">{resultSummary(t, bot)}</p>
          {bot.skipped.length > 0 ? (
            <details className="text-[12px] text-muted">
              <summary className="cursor-pointer">{t("apps.importViewBotSkipped", { count: bot.skipped.length, name: bot.name })}</summary>
              <SkipList skipped={bot.skipped} truncated={bot.skippedTruncated} />
            </details>
          ) : bot.skippedTruncated && (
            <p className="text-[12px] text-muted">{t("apps.importSkippedTruncatedNone")}</p>
          )}
        </section>
      ))}
      {result.notImported.map((bot) => (
        <section key={bot.key} className="min-w-0 rounded-xl border border-line p-2.5">
          <h4 className="min-w-0 [overflow-wrap:anywhere] text-[13.5px] font-medium">{bot.name}</h4>
          <p className="text-[12px] font-medium">{t("apps.importNotCreated")}</p>
          <p className="text-[12px] text-muted">{t(NOT_IMPORTED_REASONS[bot.reason])}</p>
          {bot.skipped.length > 0 ? (
            <details className="text-[12px] text-muted">
              <summary className="cursor-pointer">{t("apps.importViewBotSkipped", { count: bot.skipped.length, name: bot.name })}</summary>
              <SkipList skipped={bot.skipped} truncated={bot.skippedTruncated} />
            </details>
          ) : bot.skippedTruncated && (
            <p className="text-[12px] text-muted">{t("apps.importSkippedTruncatedNone")}</p>
          )}
        </section>
      ))}
      {result.failed.map((bot) => (
        <section key={bot.key} role="alert" className="min-w-0 rounded-xl border border-line p-2.5">
          <h4 className="min-w-0 [overflow-wrap:anywhere] text-[13.5px] font-medium">{bot.name}</h4>
          <p className="text-[12px] text-danger">{bot.error}</p>
          {bot.slug && <p className="text-[12px] text-muted">{t("apps.importFailedKept", { slug: bot.slug })}</p>}
        </section>
      ))}
      {other.length > 0 && (
        <details className="text-[12px] text-muted">
          <summary className="cursor-pointer">{t("apps.importOtherSkipped", { count: other.length })}</summary>
          <SkipList skipped={other} truncated={result.skippedTruncated} />
        </details>
      )}
      <div className="flex justify-end"><Pill className="min-h-11" onClick={onClose}>{t("common.close")}</Pill></div>
    </div>
  );
}

function WorkspaceTab({ source, onDone }: { source: WorkspaceSource; onDone: (result: WorkspaceImportResult) => void }) {
  const t = useT();
  const [root, setRoot] = useState("");
  const [asked, setAsked] = useState("");
  const { value, error, loading } = useLoad(() => t3Extensions.previewWorkspace(source, asked || undefined), [source, asked]);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const preview: WorkspacePreview | null = value?.preview ?? null;
  useEffect(() => setPicked(preview?.bots.map((bot) => bot.key) ?? []), [preview]);
  const run = async () => {
    setBusy(true); setFailure(null);
    try { onDone(await t3Extensions.importWorkspace(source, picked, asked || undefined)); }
    catch (problem) { setFailure(problem instanceof Error ? problem.message : "Couldn't import."); }
    finally { setBusy(false); }
  };
  return (
    <div className="space-y-2">
      {source === "hermes" && <p className="text-[12.5px] text-muted">{t("apps.importHermesHint")}</p>}
      <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); setAsked(root.trim()); }}>
        <input aria-label="Folder" value={root} onChange={(event) => setRoot(event.target.value)} placeholder={PLACEHOLDERS[source]}
          className="min-w-0 flex-1 rounded-lg border border-line bg-transparent px-2 py-1 text-[13px]" />
        <Pill variant="soft" type="submit">Look</Pill>
      </form>
      {loading ? <Spinner /> : error ? <p className="text-[13px] text-danger" role="alert">{error}</p> : preview && (
        <>
          {preview.skipped.some((skip) => skip.reason === "limit") && (
            <p className="flex items-start gap-1.5 rounded-xl border border-line p-2.5 text-[12.5px] text-muted">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />{t("apps.importLimitNotice")}
            </p>
          )}
          {!preview.bots.length && <p className="text-[13px] text-muted">Nothing to import in {preview.root}.</p>}
          {preview.bots.map((bot) => (
            <Check key={bot.key} checked={picked.includes(bot.key)} onChange={(on) => setPicked(toggle(picked, bot.key, on))}>
              <span className="block [overflow-wrap:anywhere] text-[13.5px] font-medium">{bot.name}</span>
              <span className="block text-[12px] text-muted [overflow-wrap:anywhere]">{bot.instructions || bot.memory.length || bot.skills.length ? draftSummary(t, bot) : t("apps.importPreviewNoContent")}</span>
              {(bot.skipped.length > 0 || bot.skippedTruncated) && <span className="block text-[12px] text-muted">{skipSummary(t, bot.skipped.length, bot.skippedTruncated)}</span>}
              {bot.instructions && <span className="mt-1 line-clamp-3 block whitespace-pre-wrap text-[12px] text-muted">{bot.instructions.slice(0, 400)}</span>}
            </Check>
          ))}
          {preview.skipped.length > 0 && (
            <details className="text-[12px] text-muted"><summary className="cursor-pointer">{t("apps.importViewSkipped", { count: preview.skipped.length })}</summary>
              <SkipList skipped={preview.skipped} truncated={preview.skippedTruncated} />
            </details>
          )}
          {failure && <p className="text-[13px] text-danger" role="alert">{failure}</p>}
          {preview.bots.length > 0 && <div className="flex justify-end"><Pill disabled={!picked.length || busy} onClick={() => void run()}>{busy ? "Importing…" : "Import"}</Pill></div>}
        </>
      )}
    </div>
  );
}

export function ImportWorkspaceDialog({ onClose, initialTab }: { onClose: () => void; initialTab?: Tab }) {
  const { features } = useT3Features();
  const tabs: Array<{ id: Tab; label: string }> = [
    ...(features.agentMcpServers !== "unsupported" ? [{ id: "mcp" as const, label: "MCP servers" }] : []),
    ...(features.agentSessions !== "unsupported" ? [{ id: "sessions" as const, label: "Sessions" }] : []),
    { id: "openclaw", label: "OpenClaw" },
    { id: "hermes", label: "Hermes" },
  ];
  const [tab, setTab] = useState<Tab>(initialTab ?? tabs[0].id);
  const [done, setDone] = useState<string | null>(null);
  const [imported, setImported] = useState<WorkspaceImportResult | null>(null);
  const current = tabs.some((item) => item.id === tab) ? tab : tabs[0].id;
  return (
    <Modal onClose={onClose} title="Import from your existing agents" className="w-[520px]">
      <div className="dialog-body space-y-3 px-5 pb-5">
        <div role="tablist" className="flex gap-1">
          {tabs.map((item) => (
            <button key={item.id} type="button" role="tab" aria-selected={current === item.id} onClick={() => { setTab(item.id); setDone(null); setImported(null); }}
              className={clsx("rounded-full px-3 py-1 text-[13px]", current === item.id ? "bg-active font-medium" : "text-muted hover:bg-hover")}>{item.label}</button>
          ))}
        </div>
        {done ? <p className="text-[13.5px]" role="status">{done}</p>
          : current === "mcp" ? <McpTab onDone={setDone} />
          : current === "sessions" ? <SessionsTab onDone={setDone} />
          : imported ? <WorkspaceResult result={imported} onClose={onClose} />
          : <WorkspaceTab key={current} source={current} onDone={setImported} />}
      </div>
    </Modal>
  );
}
