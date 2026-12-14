import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { ArrowRightLeft, ChevronRight, Clock, Folder, Sparkles } from "lucide-react";
import { api } from "../../lib/api";
import { ModelPicker } from "../ModelPicker";
import { CodingWorkRows } from "../MachinesPane";
import { BotExportDialog } from "../BotArchive";
import { BotMcpSection } from "../McpServers";
import { threadClient, threadTarget } from "../../lib/t3";
import { botScopedKey } from "../../lib/botThreads";
import { useLegacyValidatorRevision } from "../Avatar";
import { ThreadFamily } from "../ThreadFamily";
import { SideChatList } from "../SideChat";
import { LinkedPRList } from "../TaskChanges";
import { useRuntimeWork } from "../../lib/runtimeApi";
import { DevServersRow, runningServers, useDevServers } from "../DevServers";
import { AuditTimeline } from "../AuditTimeline";
import { AvatarEditorDialog } from "../AvatarEditor";
import { ShareTemplateModal } from "../TemplateStore";
import { Pill, Switch } from "../ui";
import { botMainThreadKey, openDialog, refreshBots, selectThread, setBotModel, toast, updateBot, useApp } from "../../store";
import { sharedObjects } from "../../lib/objectAvatars";
import { useAvatarDrawing } from "../useAvatarDrawing";
import type { Bot, ModelSelection, ScheduledTask } from "../../lib/types";
import { formatTokens, readBotUsage, totalIn } from "../../lib/usageApi";
import { pushDeviceStatus, type PushDeviceStatus } from "../../lib/push";
import { chatModelFrom } from "../../lib/routines";
import { DetailsRoutinesTab, DetailsSection } from "./DetailsRoutinesTab";
import { useT } from "../../i18n";
import { BotOwnerLine, BotVisibilitySection } from "../BotSharing";
import { useCanManageBot, useMember } from "../useTeam";

export function DetailsOverviewTab({
  bot,
  threadId,
  archived,
  tasks,
  showRoutines,
  desktopSkillsRef,
  mobileSkillsRef,
  onOpenSkills,
  onOpenRoutines,
  onOpenRoutine,
  onCreateRoutine,
}: {
  bot: Bot;
  threadId: string | null;
  archived: boolean;
  tasks: ScheduledTask[];
  showRoutines: boolean;
  desktopSkillsRef: React.Ref<HTMLButtonElement>;
  mobileSkillsRef: React.Ref<HTMLButtonElement>;
  onOpenSkills: (from: "desktop" | "mobile") => void;
  onOpenRoutines: () => void;
  onOpenRoutine: (id: string) => void;
  onCreateRoutine: () => void;
}) {
  const t = useT();
  // Team members: their routines, Apps, usage and the audit log are managed by admins.
  const member = useMember();
  const manage = useCanManageBot(bot.slug);
  return (
    <>
      {!showRoutines && !archived && threadId === bot.mainThreadId && <BotVisibilitySection slug={bot.slug} />}
      {!showRoutines && !archived && threadId === bot.mainThreadId && <BotOwnerLine slug={bot.slug} />}
      {!showRoutines && (
        <div className="profile-actions mb-6 hidden overflow-hidden rounded-[20px] bg-card px-4">
          {!member && <ProfileAction icon={<Clock size={20} />} label={t("bots.routines.title")} detail={t("bots.routines.enabledCount", { count: tasks.filter((t) => t.enabled).length })} onClick={onOpenRoutines} />}
          <ProfileAction icon={<Sparkles size={20} />} label={t("bots.skills.title")} onClick={() => onOpenSkills("mobile")} triggerRef={mobileSkillsRef} />
        </div>
      )}
      {!showRoutines && !archived && (manage || threadId !== bot.mainThreadId) && <ModelSection bot={bot} threadId={threadId} />}
      {/* A real row, not a counter: nothing is read until the page opens. */}
      {!showRoutines && !archived && (
        <div className="details-skills mb-5">
          <button
            type="button"
            ref={desktopSkillsRef}
            onClick={() => onOpenSkills("desktop")}
            className="flex min-h-11 w-full items-center gap-3 rounded-2xl bg-card px-3.5 py-2.5 text-left transition-colors hover:bg-hover"
          >
            <span className="min-w-0 flex-1">
              <span className="block text-[17px]">{t("bots.skills.title")}</span>
              <span className="block text-[12px] text-muted">{t("bots.skills.viewSkills")}</span>
            </span>
            <ChevronRight size={16} className="shrink-0 text-muted" />
          </button>
        </div>
      )}
      {!showRoutines && !archived && !member && threadId === bot.mainThreadId && <BotMcpSection bot={bot} />}
      {!showRoutines && !archived && (threadId === bot.mainThreadId || threadId === botMainThreadKey(bot)) && <BotMachineSection bot={bot} />}
      {!showRoutines && !archived && threadId === bot.mainThreadId && <CodingWorkSection bot={bot} />}
      {!showRoutines && !archived && !member && <BotUsageLine bot={bot} />}
      {!showRoutines && threadId && <DetailsPullRequests threadId={threadId} />}
      {!showRoutines && threadId && <ThreadFamily bot={bot} threadId={threadId} />}
      {!showRoutines && threadId && <SideChatList parentThreadId={threadId} />}
      {threadId && threadId !== bot.mainThreadId && bot.mainThreadId && (
        <Pill variant="soft" className="mb-4" onClick={() => bot.mainThreadId && selectThread(bot, bot.mainThreadId)}>
          {t("bots.details.backToBot", { name: bot.name })}
        </Pill>
      )}
      {!archived && (
        <div className={showRoutines ? "" : "profile-routines"}>
          <DetailsBody bot={bot} tasks={tasks} onOpenRoutine={onOpenRoutine} onCreate={onCreateRoutine} routinesOnly={showRoutines} member={member} manage={manage} />
        </div>
      )}
    </>
  );
}

/** Which model answers here. Lives with the Bot's other settings rather than in the writing row. */
function ModelSection({ bot, threadId }: { bot: Bot; threadId: string | null }) {
  const t = useT();
  const main = botMainThreadKey(bot);
  const key = !threadId || threadId === bot.mainThreadId ? main : threadId;
  const shell = useApp((s) => key ? s.threads[key] : undefined);
  const project = useApp((s) => (bot.projectId ? s.projects[botScopedKey(bot, bot.projectId)] : undefined));
  const model = key === main ? chatModelFrom(bot, shell, project) : shell?.modelSelection ?? project?.defaultModelSelection ?? null;
  const change = (selection: ModelSelection) => (key && key !== main
    ? threadClient(key).dispatch({ type: "thread.model-selection.set", threadId: threadTarget(key).threadId, modelSelection: selection })
    : setBotModel(bot.slug, selection)).catch((error: unknown) => toast(error instanceof Error ? error.message : t("bots.details.changeModelError")));
  return <div className="details-model"><DetailsSection title={t("bots.details.modelTitle")}><ModelPicker threadId={key} environmentId={bot.activeEnvironmentId ?? bot.environmentId} value={model} onChange={change} title={t("modelPicker.modelAndEffortAria")} triggerClassName="min-h-11 rounded-2xl bg-card px-3 py-1.5 hover:bg-[var(--bg-hover)]" /></DetailsSection></div>;
}

/** Which machine hosts this Bot right now, plus native T3 ThreadHandoff ("Move to machine…"). */
function BotMachineSection({ bot }: { bot: Bot }) {
  const t = useT();
  const machines = useApp((s) => s.machines);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  if (!machines || machines.length < 2) return null;
  const activeId = bot.activeEnvironmentId ?? bot.environmentId ?? "local";
  const current = machines.find((m) => m.environmentId === activeId || (activeId === "local" && m.local));
  const others = machines.filter((m) => m.status === "online" && m.environmentId !== current?.environmentId && (m.route === "local" || m.route === "direct" || m.route === "linked"));
  const offline = Boolean(current && current.status !== "online");

  const moveBot = async () => {
    const dest = target || others[0]?.environmentId;
    if (!dest || !bot.mainThreadId) return;
    setBusy(true);
    try {
      const sourceEnv = current?.local ? undefined : current?.environmentId;
      await api.handoffStart({ sourceEnvironmentId: sourceEnv, threadId: bot.mainThreadId, targetEnvironmentId: dest, botSlug: bot.slug });
      toast(t("bots.details.movedTo", { bot: bot.name, machine: others.find((m) => m.environmentId === dest)?.label ?? dest }));
      await refreshBots();
    } catch (error) {
      toast(error instanceof Error ? error.message : t("bots.details.moveError"));
    } finally {
      setBusy(false);
    }
  };

  const failover = async () => {
    const dest = target || others.find((m) => m.route === "local" || m.route === "direct")?.environmentId;
    setBusy(true);
    try {
      const res = await api.failoverBot(bot.slug, dest ? { targetEnvironmentId: dest } : {});
      toast(t("chat.failover.activeOn", { bot: bot.name, target: res.target.label }));
      await refreshBots();
    } catch (error) {
      toast(error instanceof Error ? error.message : t("bots.details.failoverError"));
    } finally {
      setBusy(false);
    }
  };

  return <div className="details-machine"><DetailsSection title={t("bots.details.activeMachineTitle")}>
    <div className="rounded-2xl bg-card px-3.5 py-3">
      <div className="flex items-center justify-between gap-2 text-[13.5px]">
        <span className="font-medium">{current?.label ?? t("bots.create.thisMachine")}</span>
        <span className="text-[12px] text-muted">{offline ? t("common.offline") : t("common.online")}</span>
      </div>
      {!bot.adopted && others.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <select aria-label={t("bots.details.destinationMachineAria")} value={target || others[0].environmentId} onChange={(e) => setTarget(e.target.value)}
            className="h-8 flex-1 rounded-lg border border-line bg-elevated px-2 text-[12.5px] outline-none">
            {others.map((m) => <option key={m.environmentId} value={m.environmentId}>{m.label}</option>)}
          </select>
          {offline ? (
            <Pill variant="soft" disabled={busy} onClick={() => void failover()}>
              {busy ? t("bots.details.continuing") : t("bots.details.continueHere")}
            </Pill>
          ) : (
            <Pill variant="soft" disabled={busy || !bot.mainThreadId} onClick={() => void moveBot()} title="Move this Bot's conversation and workspace via T3 Thread Handoff">
              <ArrowRightLeft size={13} /> {busy ? t("bots.details.moving") : t("common.move")}
            </Pill>
          )}
        </div>
      )}
    </div>
  </DetailsSection></div>;
}

/** This Bot's own "Where coding work runs", over the default in Settings → Machines. Shown once other machines exist. */
function CodingWorkSection({ bot }: { bot: Bot }) {
  const t = useT();
  const machines = useApp((s) => s.machines);
  const global = useApp((s) => s.settings?.codingWork ?? null);
  if (!machines || machines.length < 2) return null;
  const inherit = t("bots.details.codingWorkInherit", { machine: global?.preferred?.label ?? t("bots.create.thisMachine") });
  return <div className="details-coding-work"><DetailsSection title={t("bots.details.codingWorkTitle")}><div className="overflow-hidden rounded-2xl bg-card">
    <CodingWorkRows value={bot.codingWork ?? null} machines={machines} inherit={inherit}
      onChange={(codingWork) => void updateBot(bot.slug, { codingWork })} />
  </div></DetailsSection></div>;
}

function DetailsPullRequests({ threadId }: { threadId: string }) {
  const t = useT();
  const state = useRuntimeWork(threadId);
  if (!state.pullRequests.length) return null;
  return (
    <div className="details-prs">
      <DetailsSection title={t("bots.details.pullRequestsTitle")}>
        <LinkedPRList key={threadId} state={state} />
      </DetailsSection>
    </div>
  );
}

/** This Bot's token use this week; the line opens Settings → Usage. */
function BotUsageLine({ bot }: { bot: Bot }) {
  const t = useT();
  const [total, setTotal] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    readBotUsage(7).then((data) => {
      if (live) setTotal(data.rows.filter((row) => row.bot === bot.slug).reduce((sum, row) => sum + totalIn(row) + row.output, 0));
    }).catch(() => {});
    return () => { live = false; };
  }, [bot.slug]);
  if (total === null) return null;
  return <div className="details-usage mb-5"><DetailsSection title={t("nav.usage")}>
    <button onClick={() => { useApp.setState({ settingsPane: "usage" }); openDialog("settings"); }} className="flex min-h-11 w-full items-center rounded-2xl bg-card px-3.5 text-left text-[13px] text-muted enabled:hover:text-fg">
      {t("bots.details.usageTokensWeek", { tokens: formatTokens(total) })}
    </button>
  </DetailsSection></div>;
}

export function AvatarDialog({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const bots = useApp((s) => s.bots);
  const legacyRevision = useLegacyValidatorRevision();
  const shared = useMemo(() => sharedObjects(Object.values(bots)), [bots, legacyRevision]);
  const draw = useAvatarDrawing(bot);
  return <AvatarEditorDialog initial={{ shape: bot.shape, color: bot.color, material: bot.material, avatarImage: bot.avatarImage, avatarPetdex: bot.avatarPetdex, avatarDefinition: bot.avatarDefinition }} onSave={draft => updateBot(bot.slug, draft)} onClose={onClose} shared={shared} draw={draw} />;
}

function ProfileAction({ icon, label, detail, onClick, triggerRef }: { icon: React.ReactNode; label: string; detail?: string; onClick: () => void; triggerRef?: React.Ref<HTMLButtonElement> }) {
  return <button ref={triggerRef} className="flex w-full items-center gap-3 border-b border-line py-4 text-left last:border-0" onClick={onClick}><span className="text-muted">{icon}</span><span className="flex-1 text-[17px]">{label}</span><span className="text-[15px] text-muted">{detail}</span><ChevronRight size={18} className="text-muted" /></button>;
}

function DetailsBody({ bot, tasks, onOpenRoutine, onCreate, routinesOnly, member, manage }: { bot: Bot; tasks: ScheduledTask[]; onOpenRoutine: (id: string) => void; onCreate: () => void; routinesOnly: boolean; member: boolean; manage: boolean }) {
  const t = useT();
  // Nothing running (or no discovery here) means no section at all: Details stays for what exists.
  const hasDevServers = runningServers(useDevServers(bot)).length > 0;
  const [exporting, setExporting] = useState(false);
  const [sharingTemplate, setSharingTemplate] = useState(false);
  return (
    <>
      {!member && <DetailsRoutinesTab bot={bot} tasks={tasks} onOpenRoutine={onOpenRoutine} onCreate={onCreate} routinesOnly={routinesOnly} />}
      {!routinesOnly && <>
        {!member && hasDevServers && <DetailsSection title={t("bots.details.devServersTitle")}><DevServersRow bot={bot} /></DetailsSection>}
        <div className="notifications-setting"><DetailsSection title={t("bots.details.notificationsTitle")}>
          <div className="overflow-hidden rounded-2xl bg-card">
            <div className="flex items-center gap-3 px-3.5 py-3">
              <div className="notifications-label hidden min-w-0 flex-1 text-[17px]">{t("bots.details.notificationsTitle")}</div>
              <div className="notifications-inline min-w-0 flex-1 text-[13px] text-muted">{t("bots.details.notificationsDesc")}</div>
              <Switch checked={bot.notifications !== false} disabled={!manage} onChange={(v) => updateBot(bot.slug, { notifications: v })} label={t("bots.details.notificationsTitle")} />
            </div>
            <DevicePushRow />
          </div>
          <p className="notifications-below hidden">Get notified when this Bot finishes or is waiting for you</p>
        </DetailsSection></div>
        <DetailsSection title={t("bots.details.folderTitle")}>
          <div className="flex items-center gap-2 rounded-2xl bg-card px-3.5 py-3 font-mono text-[11.5px] text-muted">
            <Folder size={13} className="shrink-0" />
            <span className="truncate" title={bot.workspaceRoot}>{bot.workspaceRoot}</span>
          </div>
        </DetailsSection>
        {!member && <DetailsSection title={t("bots.details.shareTitle")}>
          <div className="overflow-hidden rounded-2xl bg-card">
            <button type="button" onClick={() => setExporting(true)} className="min-h-11 w-full px-3.5 text-left text-[13px] hover:bg-hover">{t("bots.archive.exportButton")}</button>
            <button type="button" onClick={() => setSharingTemplate(true)} className="min-h-11 w-full border-t border-line px-3.5 text-left text-[13px] hover:bg-hover">Share as Template</button>
          </div>
        </DetailsSection>}
        {exporting && <BotExportDialog bot={bot} onClose={() => setExporting(false)} />}
        {sharingTemplate && <ShareTemplateModal sourceBot={bot} onClose={() => setSharingTemplate(false)} />}
        {!member && <AuditTimeline bot={bot} />}
      </>}
    </>
  );
}

function DevicePushRow() {
  const t = useT();
  const [status, setStatus] = useState<PushDeviceStatus | null>(null);
  useEffect(() => {
    void pushDeviceStatus().then(setStatus);
  }, []);
  const stateLabel = !status ? null : !status.supported || !status.secure ? t("common.unavailable") : status.subscribed ? t("common.on") : t("common.off");
  return (
    <button
      type="button"
      onClick={() => {
        useApp.setState({ settingsPane: "notifications" });
        openDialog("settings");
      }}
      className="flex min-h-10 w-full items-center justify-between border-t border-line px-3.5 py-2.5 text-left text-[12.5px] text-muted transition-colors hover:bg-hover hover:text-fg"
    >
      <span>{t("bots.details.pushOnDevice")}</span>
      <span className="flex items-center gap-1.5 font-medium">
        {stateLabel && <span className={clsx("rounded-full px-2 py-0.5 text-[11px]", status?.subscribed ? "bg-active text-fg" : "text-muted")}>{stateLabel}</span>}
        <ChevronRight size={14} className="text-muted" />
      </span>
    </button>
  );
}
