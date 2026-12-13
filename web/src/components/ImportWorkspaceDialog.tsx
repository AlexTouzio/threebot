// "Import from your existing agents": MCP servers your other agents use, their sessions (adopted as Bots
// with history intact), and OpenClaw / Hermes workspaces (Hermes: `~/.hermes` and each of its profiles).
// Everything is previewed first and imported only when picked. Tabs whose T3 feature is missing are left out.
//
// A workspace preview can run into the import limit, and then the limit is charged to whichever Bot was read
// first. So the preview says so, and the import re-reads only the Bots that were picked: what one of them
// spends is never taken from another. Nothing is created for a Bot with nothing to bring.
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { AlertTriangle, ChevronDown } from "lucide-react";
import { Modal, Pill, Spinner } from "./ui";
import { useT, type MessageKey, type TranslateFn } from "../i18n";
import {
  t3Extensions, useT3Features,
  type AgentMcpImportPlan, type AgentSession, type ImportBotSelection, type ImportCategorySelection, type ImportedBotDraft,
  type ImportedBotResult, type ImportSkip, type NotImportedBotResult, type WorkspaceImportResult, type WorkspacePreview, type WorkspaceSource,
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
    // What the user left out is a choice, not a skip: it never turns this into a warning.
    ...((bot.excludedSkills ?? 0) + (bot.excludedMemory ?? 0) > 0 ? [t("apps.importNotSelectedSummary", { count: (bot.excludedSkills ?? 0) + (bot.excludedMemory ?? 0) })] : []),
  ].join(" · ");
}

const NOT_IMPORTED_REASONS: Record<NotImportedBotResult["reason"], MessageKey> = {
  limit: "apps.importNotImportedLimit", link: "apps.importNotImportedLink", empty: "apps.importNotImportedEmpty", "not-found": "apps.importNotImportedEmpty",
  "nothing-selected": "apps.importNotImportedNothingSelected",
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

/** A category's choice: everything but a few keys, or only the listed ones (an empty list keeps nothing). */
type PickState = ImportCategorySelection;
type BotContent = { skills: PickState; memory: PickState };
const ALL_CONTENT: BotContent = { skills: { mode: "all", exclude: [] }, memory: { mode: "all", exclude: [] } };
/** A row's keys: a grouped row (identical copies Hermes keeps twice) is checked and unchecked as one. */
const rowKeys = (row: { key: string; keys?: string[] }) => row.keys ?? [row.key];
const rowSelected = (selection: PickState, row: { key: string; keys?: string[] }) => {
  const keys = rowKeys(row);
  return selection.mode === "all" ? keys.every((key) => !selection.exclude.includes(key)) : keys.every((key) => selection.include.includes(key));
};
const toggleRow = (selection: PickState, row: { key: string; keys?: string[] }, on: boolean): PickState => {
  const keys = rowKeys(row);
  return selection.mode === "all"
    ? { mode: "all", exclude: on ? selection.exclude.filter((key) => !keys.includes(key)) : [...new Set([...selection.exclude, ...keys])] }
    : { mode: "only", include: on ? [...new Set([...selection.include, ...keys])] : selection.include.filter((key) => !keys.includes(key)) };
};
const selectedCount = (selection: PickState, rows: Array<{ key: string; keys?: string[] }>) => rows.filter((row) => rowSelected(selection, row)).length;
const isCustom = (content: BotContent) =>
  (content.skills.mode === "all" ? content.skills.exclude.length > 0 : true) || (content.memory.mode === "all" ? content.memory.exclude.length > 0 : true);
const botHasNothingSelected = (bot: ImportedBotDraft, chosen: BotContent) => {
  if (bot.instructions) return false;
  if (selectedCount(chosen.skills, bot.skills) > 0 || selectedCount(chosen.memory, bot.memory) > 0) return false;
  // A Bot emptied by the shared preview limit still brings its full content unless both categories were cleared.
  if (bot.incomplete) {
    return chosen.skills.mode === "only" && chosen.skills.include.length === 0
      && chosen.memory.mode === "only" && chosen.memory.include.length === 0;
  }
  return true;
};
const sizeLabel = (bytes: number) => bytes < 1024 ? `${Math.max(1, Math.round(bytes))} B` : `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;

/**
 * One Bot in the preview: what it would bring, and the content its user chose to keep. The Bot's checkbox and
 * the button that unfolds it are siblings: a control inside a label is opened by the same click as the label.
 */
function BotCard(props: {
  bot: ImportedBotDraft; checked: boolean; expanded: boolean; content: BotContent; search: string;
  loading: boolean; loadError: string | null; loaded: boolean; memoryOpen: string | null; showInstructions: boolean;
  onToggleBot: (on: boolean) => void; onTogglePanel: () => void; onRetryLoad: () => void;
  onContent: (kind: "skills" | "memory", selection: PickState) => void;
  onSection: (kind: "skills" | "memory", selection: PickState) => void;
  onRestore: () => void;
  onSearch: (value: string) => void; onPreview: (key: string | null) => void; onShowInstructions: (on: boolean) => void;
}) {
  const t = useT();
  const id = useId();
  const { bot, checked, expanded, content } = props;
  const custom = isCustom(content);
  const selectedSkills = selectedCount(content.skills, bot.skills);
  const selectedMemory = selectedCount(content.memory, bot.memory);
  const nothingSelected = botHasNothingSelected(bot, content);
  const instructionsOnly = Boolean(bot.instructions) && selectedSkills === 0 && selectedMemory === 0;
  const incomplete = bot.incomplete;
  const panelId = `${id}-panel`;
  const checkId = `${id}-bot`;
  const needle = props.search.trim().toLowerCase();
  const visibleSkills = needle ? bot.skills.filter((skill) => `${skill.name}\n${skill.description}`.toLowerCase().includes(needle)) : bot.skills;
  const allSkills = bot.skills.length > 0 && selectedSkills === bot.skills.length;
  const allMemory = bot.memory.length > 0 && selectedMemory === bot.memory.length;
  const stateLabel = nothingSelected ? null : custom ? t("apps.importCustomSelection") : t("apps.importAllContentSelected");
  return (
    <section className="min-w-0 rounded-xl border border-line">
      <div className="flex min-w-0 flex-wrap items-start gap-2 p-2.5">
        <input id={checkId} type="checkbox" className="mt-2 size-5 shrink-0" checked={checked} onChange={(event) => props.onToggleBot(event.target.checked)} />
        <div className="min-w-0 flex-1">
          <label htmlFor={checkId} className="block cursor-pointer text-[13.5px] font-medium [overflow-wrap:anywhere]">{bot.name}</label>
          <p className="text-[12px] text-muted [overflow-wrap:anywhere]">{bot.instructions || bot.memory.length || bot.skills.length ? draftSummary(t, bot) : t("apps.importPreviewNoContent")}</p>
          {stateLabel && <p className="text-[12px] text-muted [overflow-wrap:anywhere]">{stateLabel}</p>}
          {(bot.skipped.length > 0 || bot.skippedTruncated) && <p className="text-[12px] text-muted [overflow-wrap:anywhere]">{skipSummary(t, bot.skipped.length, bot.skippedTruncated)}</p>}
          {incomplete && (
            <p className="mt-1 flex items-start gap-1.5 text-[12px] text-attention">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />{t("apps.importIncompletePreview")}
            </p>
          )}
          {incomplete && custom && <p className="mt-1 text-[12px] text-muted [overflow-wrap:anywhere]">{t("apps.importCustomIncomplete")}</p>}
          {instructionsOnly && <p className="mt-1 text-[12px] text-muted">{t("apps.importInstructionsOnly")}</p>}
          {nothingSelected && <p className="mt-1 text-[12px] text-attention [overflow-wrap:anywhere]">{t("apps.importNothingSelected")}</p>}
          {custom && (
            <button type="button" onClick={props.onRestore} className="mt-1 min-h-11 rounded-full px-3 text-[12px] text-muted hover:bg-hover">
              {t("apps.importRestoreAllContent")}
            </button>
          )}
        </div>
        <button type="button" aria-expanded={expanded} aria-controls={panelId} onClick={props.onTogglePanel}
          className="flex min-h-11 shrink-0 items-center gap-1 rounded-full px-3 text-[12.5px] text-muted hover:bg-hover">
          {incomplete && !props.loaded ? t("apps.importLoadBotContent") : t("apps.importChooseContent")}
          <ChevronDown size={14} className={clsx("transition-transform", expanded && "rotate-180")} aria-hidden="true" />
        </button>
      </div>
      {props.loading && (
        <p className="flex items-center gap-2 px-2.5 pb-2 text-[12px] text-muted"><Spinner />{t("apps.importAnnounceLoading", { name: bot.name })}</p>
      )}
      {props.loadError && (
        <p role="alert" className="mx-2.5 mb-2 flex flex-wrap items-center gap-2 text-[12px] text-danger">
          <span className="min-w-0 [overflow-wrap:anywhere]">{props.loadError}</span>
          <button type="button" onClick={props.onRetryLoad} className="min-h-11 shrink-0 underline">{t("common.tryAgain")}</button>
        </p>
      )}
      {expanded && (
        <div id={panelId} className="min-w-0 space-y-3 border-t border-line p-2.5">
          {bot.instructions && (
            <section role="group" aria-labelledby={`${id}-instructions`} className="min-w-0 space-y-1">
              <h4 id={`${id}-instructions`} className="text-[12px] font-medium text-muted">{t("apps.importInstructions")}</h4>
              <p className="whitespace-pre-wrap text-[12px] text-muted [overflow-wrap:anywhere]">
                {props.showInstructions ? bot.instructions : Array.from(bot.instructions).slice(0, 400).join("")}
              </p>
              {(bot.instructionsTruncated || bot.instructions.length > 400) && (
                <button type="button" aria-expanded={props.showInstructions} onClick={() => props.onShowInstructions(!props.showInstructions)}
                  className="min-h-11 rounded-full px-3 text-[12px] text-muted hover:bg-hover">
                  {props.showInstructions ? t("apps.importShowLess") : t("apps.importShowMore")}
                </button>
              )}
            </section>
          )}
          <section role="group" aria-labelledby={`${id}-skills`} className="min-w-0 space-y-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h4 id={`${id}-skills`} className="min-w-0 flex-1 text-[12px] font-medium">
                {t("apps.importSkillsGroup")} <span className="font-normal text-muted">· {incomplete?.skills ? t("apps.importSkillsSelectedIncomplete", { selected: selectedSkills }) : t("apps.importSkillsSelectedOf", { selected: selectedSkills, total: bot.skills.length })}</span>
              </h4>
              {bot.skills.length > 0 && (
                <button type="button" disabled={!checked} onClick={() => props.onSection("skills", allSkills ? { mode: "only", include: [] } : { mode: "all", exclude: [] })}
                  className="min-h-11 shrink-0 rounded-full px-3 text-[12px] text-muted hover:bg-hover disabled:opacity-40">
                  {allSkills ? t("apps.importClearAll") : t("apps.importSelectAll")}
                </button>
              )}
            </div>
            {bot.skills.length >= 10 && (
              <>
                <input type="search" aria-label={t("apps.importSearchSkills")} placeholder={t("apps.importSearchSkills")} value={props.search}
                  onChange={(event) => props.onSearch(event.target.value)} className="min-h-11 w-full rounded-lg border border-line bg-transparent px-2 text-[13px]" />
                <p className="text-[11.5px] text-muted [overflow-wrap:anywhere]">{t("apps.importSelectionAllResults")}</p>
              </>
            )}
            {bot.skills.length === 0 ? <p className="text-[12px] text-muted">{t("apps.importPreviewNoContent")}</p>
              : visibleSkills.length === 0 ? <p className="text-[12px] text-muted">{t("apps.importNoSkillMatches")}</p> : (
                <ul className="min-w-0 space-y-1">
                  {visibleSkills.map((skill) => (
                    <li key={skill.key} className="min-w-0">
                      <label className="flex min-h-11 min-w-0 items-start gap-2 rounded-xl border border-line p-2 hover:bg-hover">
                        <input type="checkbox" className="mt-1 shrink-0" checked={rowSelected(content.skills, skill)} disabled={!checked}
                          onChange={(event) => props.onContent("skills", toggleRow(content.skills, skill, event.target.checked))} />
                        <span className="min-w-0 flex-1">
                          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                            <bdi className="min-w-0 text-[13px] font-medium [overflow-wrap:anywhere]">{skill.name}</bdi>
                            {skill.supportFileCount > 0 && <span className="shrink-0 text-[11.5px] text-muted">{t("apps.importSupportingFiles", { count: skill.supportFileCount })}</span>}
                          </span>
                          <span className="block text-[11.5px] text-muted [overflow-wrap:anywhere]">{skill.description || t("apps.importNoSkillDescription")}</span>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
          </section>
          <section role="group" aria-labelledby={`${id}-memory`} className="min-w-0 space-y-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h4 id={`${id}-memory`} className="min-w-0 flex-1 text-[12px] font-medium">
                {t("apps.importMemoryGroup")} <span className="font-normal text-muted">· {t("apps.importMemorySelectedOf", { selected: selectedMemory, total: bot.memory.length })}</span>
              </h4>
              {bot.memory.length > 0 && (
                <button type="button" disabled={!checked} onClick={() => props.onSection("memory", allMemory ? { mode: "only", include: [] } : { mode: "all", exclude: [] })}
                  className="min-h-11 shrink-0 rounded-full px-3 text-[12px] text-muted hover:bg-hover disabled:opacity-40">
                  {allMemory ? t("apps.importClearAll") : t("apps.importSelectAll")}
                </button>
              )}
            </div>
            {bot.memory.length === 0 ? <p className="text-[12px] text-muted">{t("apps.importPreviewNoContent")}</p> : (
              <ul className="min-w-0 space-y-1">
                {bot.memory.map((memory) => {
                  const open = props.memoryOpen === memory.key;
                  const previewId = `${id}-memory-${memory.key}`;
                  return (
                    <li key={memory.key} className="min-w-0">
                      <div className="flex min-h-11 min-w-0 flex-wrap items-center gap-2 rounded-xl border border-line p-2">
                        <input id={`${id}-check-${memory.key}`} type="checkbox" className="shrink-0" checked={rowSelected(content.memory, memory)} disabled={!checked}
                          onChange={(event) => props.onContent("memory", toggleRow(content.memory, memory, event.target.checked))} />
                        <label htmlFor={`${id}-check-${memory.key}`} className="min-w-0 flex-1 cursor-pointer text-[13px] [overflow-wrap:anywhere]"><bdi>{memory.name}</bdi></label>
                        <button type="button" aria-expanded={open} aria-controls={previewId} onClick={() => props.onPreview(open ? null : memory.key)}
                          className="min-h-11 shrink-0 rounded-full px-3 text-[12px] text-muted hover:bg-hover">
                          {open ? t("apps.importHidePreview") : t("apps.importPreviewContent")}
                        </button>
                      </div>
                      {open && (
                        <div id={previewId} className="mt-1 min-w-0 rounded-xl border border-line p-2">
                          {memory.preview
                            ? <p className="whitespace-pre-wrap text-[12px] [overflow-wrap:anywhere]">{memory.preview}</p>
                            : <p className="text-[12px] text-muted">{t("apps.importPreviewEmpty")}</p>}
                          {memory.truncated && (
                            <p className="mt-1 text-[11.5px] text-muted [overflow-wrap:anywhere]">
                              {t("apps.importPreviewTruncated", { shown: sizeLabel(new TextEncoder().encode(memory.preview).length), total: sizeLabel(memory.bytes) })}
                            </p>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      )}
    </section>
  );
}

function WorkspaceTab({ source, onDone }: { source: WorkspaceSource; onDone: (result: WorkspaceImportResult) => void }) {
  const t = useT();
  const [root, setRoot] = useState("");
  const [asked, setAsked] = useState("");
  const { value, error, loading } = useLoad(() => t3Extensions.previewWorkspace(source, asked || undefined), [source, asked]);
  const [picked, setPicked] = useState<string[]>([]);
  const [content, setContent] = useState<Record<string, BotContent>>({});
  // Bots read alone after the shared preview ran out of budget: they replace the row on screen and nothing else.
  const [extra, setExtra] = useState<Record<string, ImportedBotDraft>>({});
  const [open, setOpen] = useState<string[]>([]);
  const [search, setSearch] = useState<Record<string, string>>({});
  const [memoryOpen, setMemoryOpen] = useState<{ bot: string; key: string } | null>(null);
  const [showInstructions, setShowInstructions] = useState<string[]>([]);
  const [loadingBot, setLoadingBot] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<{ bot: string; message: string } | null>(null);
  const [live, setLive] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const preview: WorkspacePreview | null = value?.preview ?? null;
  const bots = useMemo(() => (preview ? preview.bots.map((bot) => extra[bot.key] ?? bot) : []), [preview, extra]);
  useEffect(() => {
    if (!preview) return;
    setPicked(preview.bots.map((bot) => bot.key));
    setContent({});
    setExtra({});
    setOpen([]);
    setSearch({});
    setMemoryOpen(null);
    setLoadError(null);
  }, [preview]);
  const contentFor = (botKey: string) => content[botKey] ?? ALL_CONTENT;
  const customize = (botKey: string, kind: "skills" | "memory", selection: PickState) => setContent((previous) => {
    const current = previous[botKey] ?? ALL_CONTENT;
    return { ...previous, [botKey]: { ...current, [kind]: selection } };
  });
  const restore = (botKey: string) => setContent((previous) => { const next = { ...previous }; delete next[botKey]; return next; });
  /** A Bot with no instructions and nothing selected would be an empty Bot: Import waits until that changes. */
  const blocked = picked.some((botKey) => {
    const bot = bots.find((entry) => entry.key === botKey);
    return bot ? botHasNothingSelected(bot, contentFor(botKey)) : false;
  });
  const payload = (): ImportBotSelection[] => picked.flatMap((botKey) => {
    const chosen = content[botKey];
    if (!chosen || !isCustom(chosen)) return [];
    const entry: ImportBotSelection = { botKey };
    if (chosen.skills.mode !== "all" || chosen.skills.exclude.length) entry.skills = chosen.skills;
    if (chosen.memory.mode !== "all" || chosen.memory.exclude.length) entry.memory = chosen.memory;
    return [entry];
  });
  /** Re-read one Bot with the whole budget, keeping every choice already made on screen. */
  const loadBot = async (botKey: string) => {
    const name = bots.find((bot) => bot.key === botKey)?.name ?? botKey;
    setLoadingBot(botKey);
    setLoadError(null);
    setLive(t("apps.importAnnounceLoading", { name }));
    try {
      const answer = await t3Extensions.previewWorkspace(source, asked || undefined, [botKey]);
      const found = answer.preview.bots.find((bot) => bot.key === botKey);
      if (!found) throw new Error("That Bot isn't there any more.");
      setExtra((previous) => ({ ...previous, [botKey]: found }));
      setLive(t("apps.importAnnounceLoaded", { name: found.name }));
    } catch (problem) {
      setLoadError({ bot: botKey, message: problem instanceof Error ? problem.message : "Couldn't load this Bot." });
    } finally {
      setLoadingBot(null);
    }
  };
  const togglePanel = (bot: ImportedBotDraft) => {
    const isOpen = open.includes(bot.key);
    if (!isOpen && bot.incomplete && !extra[bot.key]) {
      setOpen((previous) => [...previous, bot.key]);
      void loadBot(bot.key);
      return;
    }
    setOpen((previous) => isOpen ? previous.filter((key) => key !== bot.key) : [...previous, bot.key]);
  };
  const announce = (value: string) => setLive(value);
  const run = async () => {
    setBusy(true); setFailure(null);
    try { onDone(await t3Extensions.importWorkspace(source, picked, asked || undefined, payload())); }
    catch (problem) { setFailure(problem instanceof Error ? problem.message : "Couldn't import."); }
    finally { setBusy(false); }
  };
  return (
    <div className="space-y-2">
      {source === "hermes" && <p className="text-[12.5px] text-muted">{t("apps.importHermesHint")}</p>}
      <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); setAsked(root.trim()); }}>
        <input aria-label="Folder" value={root} onChange={(event) => setRoot(event.target.value)} placeholder={PLACEHOLDERS[source]}
          className="min-h-11 min-w-0 flex-1 rounded-lg border border-line bg-transparent px-2 py-1 text-[13px]" />
        <Pill variant="soft" type="submit" className="min-h-11">Look</Pill>
      </form>
      {loading ? <Spinner /> : error ? <p className="text-[13px] text-danger" role="alert">{error}</p> : preview && (
        <>
          {preview.skipped.some((skip) => skip.reason === "limit") && (
            <p className="flex items-start gap-1.5 rounded-xl border border-line p-2.5 text-[12.5px] text-muted">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden="true" />{t("apps.importLimitNotice")}
            </p>
          )}
          {!bots.length && <p className="text-[13px] text-muted">Nothing to import in {preview.root}.</p>}
          {bots.map((bot) => (
            <BotCard key={bot.key} bot={bot} checked={picked.includes(bot.key)} expanded={open.includes(bot.key)}
              content={contentFor(bot.key)} search={search[bot.key] ?? ""} loading={loadingBot === bot.key}
              loadError={loadError?.bot === bot.key ? loadError.message : null} loaded={Boolean(extra[bot.key])}
              memoryOpen={memoryOpen?.bot === bot.key ? memoryOpen.key : null} showInstructions={showInstructions.includes(bot.key)}
              onToggleBot={(on) => setPicked((previous) => toggle(previous, bot.key, on))}
              onTogglePanel={() => togglePanel(bot)}
              onRetryLoad={() => void loadBot(bot.key)}
              onContent={(kind, selection) => customize(bot.key, kind, selection)}
              onSection={(kind, selection) => {
                customize(bot.key, kind, selection);
                const all = selection.mode === "all" && selection.exclude.length === 0;
                announce(t(all ? "apps.importAnnounceAll" : "apps.importAnnounceCustom", { name: bot.name }));
              }}
              onRestore={() => { restore(bot.key); announce(t("apps.importAnnounceRestored", { name: bot.name })); }}
              onSearch={(value) => setSearch((previous) => ({ ...previous, [bot.key]: value }))}
              onPreview={(key) => setMemoryOpen(key ? { bot: bot.key, key } : null)}
              onShowInstructions={(on) => setShowInstructions((previous) => toggle(previous, bot.key, on))} />
          ))}
          {preview.skipped.length > 0 && (
            <details className="text-[12px] text-muted"><summary className="cursor-pointer">{t("apps.importViewSkipped", { count: preview.skipped.length })}</summary>
              <SkipList skipped={preview.skipped} truncated={preview.skippedTruncated} />
            </details>
          )}
          {failure && <p className="text-[13px] text-danger" role="alert">{failure}</p>}
          {/* One live region for the actions that change a whole section: checkboxes stay silent as they're read by their label. */}
          <p role="status" aria-live="polite" className="sr-only">{live}</p>
          {bots.length > 0 && (
            <div className="flex justify-end">
              <Pill className="min-h-11" disabled={!picked.length || busy || blocked} onClick={() => void run()}>
                {busy ? "Importing…" : t("apps.importButtonBots", { count: picked.length })}
              </Pill>
            </div>
          )}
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
