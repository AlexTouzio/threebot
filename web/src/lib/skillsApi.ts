import { isRecord, providerRecords } from "./providerData";
import { workspaceClient } from "./workspaceTransport";
export type ProviderSkill = { key: string; instanceId: string; provider: string; name: string; title: string; description: string; enabled: boolean; invocable: boolean; scope: string; cwd: string | null };
/** Use only an exact workspace snapshot when present; never another Bot's snapshot. */
export function parseSkills(value: unknown, cwd: string | null): ProviderSkill[] {
  return providerRecords(value).flatMap((provider) => {
    if (typeof provider.instanceId !== "string" || typeof provider.displayName !== "string") return [];
    const instanceId = provider.instanceId;
    const providerName = provider.displayName;
    const snapshot = cwd && Array.isArray(provider.workspaceSnapshots) ? provider.workspaceSnapshots.find((snapshot) => isRecord(snapshot) && snapshot.cwd === cwd) : null;
    const skills = isRecord(snapshot) ? snapshot.skills : provider.skills;
    if (!Array.isArray(skills)) return [];
    return skills.flatMap((skill): ProviderSkill[] => {
      if (!isRecord(skill) || typeof skill.name !== "string" || typeof skill.enabled !== "boolean") return [];
      return [{ key: `${instanceId}:${skill.name}`, instanceId, provider: providerName, name: skill.name, title: typeof skill.displayName === "string" ? skill.displayName : skill.name, description: typeof skill.description === "string" ? skill.description : typeof skill.shortDescription === "string" ? skill.shortDescription : "", enabled: skill.enabled, invocable: skill.userInvocable !== false, scope: typeof skill.scope === "string" ? skill.scope : "Provider", cwd: isRecord(snapshot) ? cwd : null }];
    });
  });
}

/** Refreshes discovery only; model rediscovery is explicitly disabled. */
export async function refreshWorkspaceSkills(instanceId: string, cwd: string, threadId: string | null = null) {
  return workspaceClient(threadId).call<unknown>("server.refreshProviders", { instanceId, cwd, refreshModels: false, workspaceSnapshotsOnDemand: true });
}

/** The folders a harness reads skills from. A Bot's provider never reads the other harnesses' folders. */
export type SkillFolder = ".agents/skills" | ".claude/skills" | ".codex/skills" | ".pi/skills";
export const SKILL_FOLDERS: readonly SkillFolder[] = [".agents/skills", ".claude/skills", ".codex/skills", ".pi/skills"];
export type BotSkill = { name: string; title: string; description: string; folder: SkillFolder; path: string };

/** What one canonical skill's copy in one harness folder looks like, as the gateway last read it. */
export type SkillSyncStatus = "synced" | "pending" | "unmanaged" | "modified" | "git-tracked" | "symlink";
export type SkillTargetState = { root: SkillFolder; destination: string; status: SkillSyncStatus; replaceableSymlink?: boolean };
/** A skill in the Bot's own `.bot/skills/`, which the gateway copies into the harness folders. */
export type CanonicalSkill = { slug: string; title: string; description: string; targets: SkillTargetState[]; disabled?: boolean };
export type SkillSyncSummary = { written: number; unchanged: number; deleted: number; conflicts: number };
/** What came back from sharing one harness skill: the canonical skill and where its copies stand. */
export type SharedSkill = { slug: string; sourceFolder: SkillFolder; targets: SkillTargetState[] };
export type SharedBotSkill = { slug: string; title: string; description: string; enabled: boolean; availability: "available" | "missing" | "unreadable"; overriddenByBot: boolean; targets: SkillTargetState[]; usedBy: { slug: string; name: string }[] };
export type SharedLibrarySkill = { slug: string; title: string; description: string; usedBy: { slug: string; name: string }[]; usageCount: number };
export type SharedLibraryBot = { slug: string; name: string; sharedSkills: string[] };
export type SharedLibrary = { skills: SharedLibrarySkill[]; bots: SharedLibraryBot[]; incomplete: boolean };
export type SharedSkillDeleteResult = { removed: boolean; cleanup: { slug: string; summary?: SkillSyncSummary }[]; library: SharedLibrary };
/** Where a skill a new session loads came from, in the order a harness resolves a name it finds twice. */
export type EffectiveSkillOrigin = "bot" | "shared" | "project" | "user" | "plugin" | "harness";
/** `enforced` is a copy Threebot owns; `suggested` is the harness's own, loaded for every Bot it serves. */
export type EffectiveSkillEnforcement = "enforced" | "suggested";
/** Inherit / Enable / Disable for one inherited skill, kept in the Bot's own T3 project settings. */
export type InheritedSkillState = "inherit" | "enable" | "disable";
export const INHERITED_SKILL_STATES: readonly InheritedSkillState[] = ["inherit", "enable", "disable"];
/** Why a row's project switch is read only. */
export type InheritedSkillReadOnly = "managed" | "managed-copy" | "plugin" | "other-harness" | "name-mismatch" | "name-unsupported";
/** Why none of this Bot's inherited skills can take a project switch. */
export type InheritedSkillsBlock = "t3-unsupported" | "t3-unreachable" | "no-project" | "adopted" | "shared-project" | "portable" | "remote";
export type InheritedSkillControl = {
  /** The name T3 matches, ignoring case; one switch covers every copy with it. */
  name: string; state: InheritedSkillState; environmentOff: boolean;
  /** Off for the next Claude and Codex sessions T3 starts for this Bot. */
  off: boolean; editable: boolean; readOnly?: InheritedSkillReadOnly; copies: number;
  /** Offered, but `untouched` harnesses (Pi, Antigravity) load the name too and take no switch from T3. */
  partial?: { reaches: EffectiveSkill["harnesses"]; untouched: EffectiveSkill["harnesses"] };
  /** Read only, yet the Bot's project still holds a switch for the name: only Inherit, which clears it. */
  clearable?: true;
};
export type EffectiveSkill = {
  slug: string; title: string; description: string; origin: EffectiveSkillOrigin; source: string;
  harnesses: ("claude" | "codex" | "pi" | "antigravity")[]; enforcement: EffectiveSkillEnforcement; disabled: boolean;
  /** For a copy another source replaced everywhere it was loaded. */
  shadowedBy?: string;
  /** This name's switch in the Bot's T3 project, when the gateway could read it. */
  t3?: InheritedSkillControl;
};
export type EffectiveSkills = {
  skills: EffectiveSkill[]; shadowed: EffectiveSkill[]; incomplete: boolean;
  /** Whether inherited skills can take a project switch for this Bot; absent on gateways from before it. */
  inherited?: { available: true } | { available: false; reason: InheritedSkillsBlock };
};
/** What one Bot's workspace holds. `available: false` says why nothing was read; never that there are none. */
export type BotSkills = { available: boolean; reason?: "remote" | "unsupported"; skills: BotSkill[]; incomplete: boolean; canonical: CanonicalSkill[]; manifestError: boolean; shared: SharedBotSkill[]; sharedIncomplete: boolean; effective?: EffectiveSkills };
export type BotSkillsResult = BotSkills & { summary?: SkillSyncSummary; adopted?: SharedSkill };

export type SkillHarness = { id: "claude" | "codex" | "pi" | "antigravity" | "unknown"; name: string };
const HARNESSES: Record<Exclude<SkillHarness["id"], "unknown">, { name: string; folders: SkillFolder[]; unknown: SkillFolder[] }> = {
  claude: { name: "Claude", folders: [".claude/skills"], unknown: [] },
  codex: { name: "Codex", folders: [".agents/skills", ".codex/skills"], unknown: [] },
  pi: { name: "Pi", folders: [".agents/skills", ".pi/skills"], unknown: [] },
  // Antigravity is known to read .agents/skills; the rest is not observed, so it is not claimed either way.
  antigravity: { name: "Antigravity", folders: [".agents/skills"], unknown: [".claude/skills", ".codex/skills", ".pi/skills"] },
};
const HARNESS_IDS: Record<string, Exclude<SkillHarness["id"], "unknown">> = { claudeagent: "claude", claude: "claude", codex: "codex", pi: "pi", antigravity: "antigravity" };

export const UNKNOWN_HARNESS: SkillHarness = { id: "unknown", name: "This provider" };

/** Which harness the Bot's own model comes from, checking the provider's driver for custom instance ids. */
export function skillHarness(
  model: { instanceId?: unknown; driverKind?: unknown; driver?: unknown } | null | undefined,
  providers: readonly { instanceId: string; driver?: unknown; driverKind?: unknown }[] = [],
): SkillHarness {
  const provider = typeof model?.instanceId === "string"
    ? providers.find((entry) => entry.instanceId === model.instanceId)
    : undefined;
  for (const value of [provider?.driver, provider?.driverKind, model?.driver, model?.driverKind, model?.instanceId]) {
    if (typeof value !== "string") continue;
    const id = HARNESS_IDS[value.trim().toLowerCase()];
    if (id) return { id, name: HARNESSES[id].name };
  }
  return UNKNOWN_HARNESS;
}

/** The driver behind a provider instance (custom instance ids included), when the app knows it. */
export function resolveProviderDriver(instanceId: string | null | undefined, providers: readonly { instanceId: string; driver?: unknown; driverKind?: unknown }[]): string | undefined {
  if (!instanceId) return undefined;
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  for (const value of [provider?.driver, provider?.driverKind]) {
    if (typeof value === "string" && value) return value;
  }
  return undefined;
}

const DRIVER_NAMES: Record<string, string> = { codex: "Codex", claudeAgent: "Claude", pi: "Pi", antigravity: "Antigravity" };
/** The harness drivers known to read one skill folder, with the names their icons are labelled by in text. */
export function folderHarnessDrivers(folder: string): { driver: string; name: string }[] {
  const drivers = folder === ".claude/skills" ? ["claudeAgent"]
    : folder === ".codex/skills" ? ["codex"]
    : folder === ".pi/skills" ? ["pi"]
    : folder === ".agents/skills" ? ["codex", "pi", "antigravity"]
    : [];
  return drivers.map((driver) => ({ driver, name: DRIVER_NAMES[driver] ?? driver }));
}

export type FolderCompatibility = "discovered" | "unknown" | "mismatch";
/** Whether the Bot's own harness reads a folder: known, known-not-to, or not something to claim. */
export function folderCompatibility(harness: SkillHarness, folder: SkillFolder): FolderCompatibility {
  if (harness.id === "unknown") return "unknown";
  const { folders, unknown } = HARNESSES[harness.id];
  if (folders.includes(folder)) return "discovered";
  return unknown.includes(folder) ? "unknown" : "mismatch";
}

const describeSkill = (value: unknown): BotSkill | null => {
  if (!isRecord(value)) return null;
  const { name, title, description, folder, path: file } = value;
  if (typeof name !== "string" || !name || typeof folder !== "string" || typeof file !== "string") return null;
  if (!SKILL_FOLDERS.includes(folder as SkillFolder)) return null;
  return { name, title: typeof title === "string" && title ? title : name, description: typeof description === "string" ? description : "", folder: folder as SkillFolder, path: file };
};

const TARGET_STATUSES: readonly SkillSyncStatus[] = ["synced", "pending", "unmanaged", "modified", "git-tracked", "symlink"];

const describeTarget = (value: unknown): SkillTargetState | null => {
  if (!isRecord(value)) return null;
  const { root, destination, status } = value;
  if (typeof root !== "string" || !SKILL_FOLDERS.includes(root as SkillFolder)) return null;
  if (typeof destination !== "string" || !destination) return null;
  if (typeof status !== "string" || !TARGET_STATUSES.includes(status as SkillSyncStatus)) return null;
  return { root: root as SkillFolder, destination, status: status as SkillSyncStatus, ...(value.replaceableSymlink === true ? { replaceableSymlink: true } : {}) };
};

const describeCanonical = (value: unknown): CanonicalSkill | null => {
  if (!isRecord(value) || typeof value.slug !== "string" || !value.slug) return null;
  return {
    slug: value.slug,
    title: typeof value.title === "string" && value.title ? value.title : value.slug,
    description: typeof value.description === "string" ? value.description : "",
    targets: Array.isArray(value.targets) ? value.targets.flatMap((target) => describeTarget(target) ?? []) : [],
    ...(value.disabled === true ? { disabled: true } : {}),
  };
};

const ORIGINS: readonly EffectiveSkillOrigin[] = ["bot", "shared", "project", "user", "plugin", "harness"];
const EFFECTIVE_HARNESSES = ["claude", "codex", "pi", "antigravity"] as const;

const describeEffectiveSkill = (value: unknown): EffectiveSkill | null => {
  if (!isRecord(value) || typeof value.slug !== "string" || !value.slug) return null;
  if (typeof value.origin !== "string" || !ORIGINS.includes(value.origin as EffectiveSkillOrigin)) return null;
  if (typeof value.source !== "string" || !value.source) return null;
  const enforcement = value.enforcement === "enforced" ? "enforced" : "suggested";
  const harnesses = Array.isArray(value.harnesses)
    ? value.harnesses.filter((entry): entry is EffectiveSkill["harnesses"][number] => typeof entry === "string" && (EFFECTIVE_HARNESSES as readonly string[]).includes(entry))
    : [];
  const t3 = describeControl(value.t3);
  return {
    slug: value.slug,
    title: typeof value.title === "string" && value.title ? value.title : value.slug,
    description: typeof value.description === "string" ? value.description : "",
    origin: value.origin as EffectiveSkillOrigin,
    source: value.source,
    harnesses,
    enforcement,
    // Only an enforced copy can be turned off, whatever a gateway says.
    disabled: enforcement === "enforced" && value.disabled === true,
    ...(typeof value.shadowedBy === "string" && value.shadowedBy ? { shadowedBy: value.shadowedBy } : {}),
    ...(t3 ? { t3 } : {}),
  };
};

const READ_ONLY: readonly InheritedSkillReadOnly[] = ["managed", "managed-copy", "plugin", "other-harness", "name-mismatch", "name-unsupported"];
const BLOCKS: readonly InheritedSkillsBlock[] = ["t3-unsupported", "t3-unreachable", "no-project", "adopted", "shared-project", "portable", "remote"];

const describeControl = (value: unknown): InheritedSkillControl | undefined => {
  if (!isRecord(value) || typeof value.name !== "string" || !value.name) return undefined;
  if (!INHERITED_SKILL_STATES.includes(value.state as InheritedSkillState)) return undefined;
  const readOnly = READ_ONLY.includes(value.readOnly as InheritedSkillReadOnly) ? value.readOnly as InheritedSkillReadOnly : undefined;
  // A row is only a switch when the gateway says so and names nothing that makes it read only.
  const editable = value.editable === true && !readOnly;
  const state = value.state as InheritedSkillState;
  const harnesses = (list: unknown) => Array.isArray(list) ? EFFECTIVE_HARNESSES.filter((harness) => list.includes(harness)) : [];
  const partial = editable && isRecord(value.partial) ? { reaches: harnesses(value.partial.reaches), untouched: harnesses(value.partial.untouched) } : null;
  return {
    name: value.name,
    state,
    environmentOff: value.environmentOff === true,
    off: value.off === true,
    editable,
    ...(readOnly ? { readOnly } : {}),
    copies: typeof value.copies === "number" && value.copies > 0 ? value.copies : 1,
    ...(partial && partial.reaches.length > 0 && partial.untouched.length > 0 ? { partial } : {}),
    // Clearing is offered only for a switch the project still holds on a row that is otherwise read only.
    ...(value.clearable === true && !editable && state !== "inherit" ? { clearable: true as const } : {}),
  };
};

const describeInherited = (value: unknown): EffectiveSkills["inherited"] => {
  if (!isRecord(value)) return undefined;
  if (value.available === true) return { available: true };
  return { available: false, reason: BLOCKS.includes(value.reason as InheritedSkillsBlock) ? value.reason as InheritedSkillsBlock : "t3-unsupported" };
};

const describeEffective = (value: unknown): EffectiveSkills | undefined => {
  if (!isRecord(value)) return undefined;
  const inherited = describeInherited(value.inherited);
  return {
    skills: Array.isArray(value.skills) ? value.skills.flatMap((entry) => describeEffectiveSkill(entry) ?? []) : [],
    shadowed: Array.isArray(value.shadowed) ? value.shadowed.flatMap((entry) => describeEffectiveSkill(entry) ?? []) : [],
    incomplete: value.incomplete === true,
    ...(inherited ? { inherited } : {}),
  };
};

const describeSharedBotSkill = (value: unknown): SharedBotSkill | null => {
  if (!isRecord(value) || typeof value.slug !== "string" || !value.slug) return null;
  const usedBy = Array.isArray(value.usedBy) ? value.usedBy.flatMap((entry) => isRecord(entry) && typeof entry.slug === "string" && typeof entry.name === "string" ? [{ slug: entry.slug, name: entry.name }] : []) : [];
  return {
    slug: value.slug,
    title: typeof value.title === "string" && value.title ? value.title : value.slug,
    description: typeof value.description === "string" ? value.description : "",
    enabled: value.enabled === true,
    availability: value.availability === "available" || value.availability === "unreadable" ? value.availability : "missing",
    overriddenByBot: value.overriddenByBot === true,
    targets: Array.isArray(value.targets) ? value.targets.flatMap((target) => describeTarget(target) ?? []) : [],
    usedBy,
  };
};

const describeSharedLibrary = (value: unknown): SharedLibrary => {
  if (!isRecord(value)) return { skills: [], bots: [], incomplete: false };
  const skills = Array.isArray(value.skills) ? value.skills.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.slug !== "string" || !entry.slug) return [];
    const usedBy = Array.isArray(entry.usedBy) ? entry.usedBy.flatMap((bot) => isRecord(bot) && typeof bot.slug === "string" && typeof bot.name === "string" ? [{ slug: bot.slug, name: bot.name }] : []) : [];
    return [{ slug: entry.slug, title: typeof entry.title === "string" && entry.title ? entry.title : entry.slug, description: typeof entry.description === "string" ? entry.description : "", usedBy, usageCount: typeof entry.usageCount === "number" ? entry.usageCount : usedBy.length }];
  }) : [];
  const bots = Array.isArray(value.bots) ? value.bots.flatMap((entry) => isRecord(entry) && typeof entry.slug === "string" ? [{ slug: entry.slug, name: typeof entry.name === "string" && entry.name ? entry.name : entry.slug, sharedSkills: Array.isArray(entry.sharedSkills) ? entry.sharedSkills.filter((slug): slug is string => typeof slug === "string") : [] }] : []) : [];
  return { skills, bots, incomplete: value.incomplete === true };
};

/** One answer from the skills routes, whether it was a read or a write. */
function parseBotSkills(value: unknown): BotSkills {
  if (!isRecord(value) || typeof value.available !== "boolean") throw new Error("Couldn't check this Bot's workspace.");
  if (!value.available) return { available: false, reason: value.reason === "remote" ? "remote" : "unsupported", skills: [], incomplete: false, canonical: [], manifestError: false, shared: [], sharedIncomplete: false };
  const effective = describeEffective(value.effective);
  return {
    available: true,
    skills: Array.isArray(value.skills) ? value.skills.flatMap((entry) => describeSkill(entry) ?? []) : [],
    incomplete: value.incomplete === true,
    canonical: Array.isArray(value.canonical) ? value.canonical.flatMap((entry) => describeCanonical(entry) ?? []) : [],
    manifestError: value.manifestError === true,
    shared: Array.isArray(value.shared) ? value.shared.flatMap((entry) => describeSharedBotSkill(entry) ?? []) : [],
    sharedIncomplete: value.sharedIncomplete === true,
    ...(effective ? { effective } : {}),
  };
}

/** The skills in this Bot's own workspace. A gateway from before this route answers 404. */
export async function readBotSkills(slug: string, signal?: AbortSignal): Promise<BotSkills> {
  const response = await fetch(`/api/bots/${encodeURIComponent(slug)}/skills`, { signal, cache: "no-store", headers: { accept: "application/json" } });
  if (response.status === 404) return { available: false, reason: "unsupported", skills: [], incomplete: false, canonical: [], manifestError: false, shared: [], sharedIncomplete: false };
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new Error("Couldn't check this Bot's workspace.");
  return parseBotSkills(value);
}

const describeShared = (value: unknown): SharedSkill | undefined => {
  if (!isRecord(value) || typeof value.slug !== "string" || typeof value.sourceFolder !== "string") return undefined;
  if (!SKILL_FOLDERS.includes(value.sourceFolder as SkillFolder)) return undefined;
  return { slug: value.slug, sourceFolder: value.sourceFolder as SkillFolder, targets: Array.isArray(value.targets) ? value.targets.flatMap((target) => describeTarget(target) ?? []) : [] };
};

/** One explicit write against a Bot's skills; the whole state comes back, so the page never guesses. */
async function writeBotSkills(path: string, body: unknown, signal?: AbortSignal): Promise<BotSkillsResult> {
  const response = await fetch(path, {
    method: "POST",
    signal,
    cache: "no-store",
    headers: body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new Error(isRecord(value) && typeof value.error === "string" ? value.error : "Couldn't update this Bot's skills.");
  return {
    ...parseBotSkills(value),
    summary: isRecord(value) && isRecord(value.summary) ? (value.summary as SkillSyncSummary) : undefined,
    adopted: isRecord(value) ? describeShared(value.adopted) : undefined,
  };
}

/** Copies the Bot's canonical skills into the harness folders, and removes the copies it still owns. */
export async function requestSkillsSync(slug: string, signal?: AbortSignal): Promise<BotSkillsResult> {
  return writeBotSkills(`/api/bots/${encodeURIComponent(slug)}/skills/sync`, undefined, signal);
}

/** Copies one harness skill into the Bot's canonical folder, so every harness reads it. */
export async function shareBotSkill(slug: string, skill: { sourceFolder: SkillFolder; slug: string }, signal?: AbortSignal): Promise<BotSkillsResult> {
  return writeBotSkills(`/api/bots/${encodeURIComponent(slug)}/skills/adopt`, { sourceFolder: skill.sourceFolder, slug: skill.slug }, signal);
}

/** Replaces the exact-folder symlink at `<root>/<slug>` with Threebot's managed copy; the link target is untouched. */
export async function replaceSkillSymlink(botSlug: string, target: { root: string; slug: string }, signal?: AbortSignal): Promise<BotSkillsResult> {
  return writeBotSkills(`/api/bots/${encodeURIComponent(botSlug)}/skills/replace-symlink`, { root: target.root, slug: target.slug }, signal);
}

/** Turns one shared-library skill on or off for one Bot, and returns the Bot's updated skill state. */
export async function toggleSharedSkill(botSlug: string, skillSlug: string, enabled: boolean, signal?: AbortSignal): Promise<BotSkillsResult> {
  return writeBotSkills(`/api/bots/${encodeURIComponent(botSlug)}/skills/shared`, { slug: skillSlug, enabled }, signal);
}

/** Keeps one of the Bot's own skills in its folder but stops this Bot loading it. */
export async function setBotSkillDisabled(botSlug: string, skillSlug: string, disabled: boolean, signal?: AbortSignal): Promise<BotSkillsResult> {
  return writeBotSkills(`/api/bots/${encodeURIComponent(botSlug)}/skills/policy`, { slug: skillSlug, disabled }, signal);
}

/**
 * Inherit, Enable or Disable one inherited skill for this Bot's new Claude and Codex sessions, in its own T3
 * project. The name covers every copy with it; the gateway checks again that the switch is this Bot's alone.
 */
export async function setInheritedSkill(botSlug: string, name: string, state: InheritedSkillState, signal?: AbortSignal): Promise<BotSkillsResult> {
  return writeBotSkills(`/api/bots/${encodeURIComponent(botSlug)}/skills/inherited`, { name, state }, signal);
}

/** Adds one of this Bot's canonical skills to the shared library (it does not turn it on elsewhere). */
export async function promoteToShared(botSlug: string, skillSlug: string, signal?: AbortSignal): Promise<BotSkillsResult> {
  return writeBotSkills(`/api/bots/${encodeURIComponent(botSlug)}/skills/promote`, { slug: skillSlug }, signal);
}

/** The shared library and which Bots use each skill; null on gateways from before this route. */
export async function readSharedLibrary(signal?: AbortSignal): Promise<SharedLibrary | null> {
  const response = await fetch(`/api/skills/shared`, { signal, cache: "no-store", headers: { accept: "application/json" } });
  if (response.status === 404) return null;
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new Error(isRecord(value) && typeof value.error === "string" ? value.error : "Couldn't load the shared skill library.");
  return describeSharedLibrary(value);
}

/** Removes one skill from the shared library; Bots keep their setting and the skill reports as missing. */
export async function deleteSharedSkill(skillSlug: string, signal?: AbortSignal): Promise<SharedSkillDeleteResult> {
  const response = await fetch(`/api/skills/shared/${encodeURIComponent(skillSlug)}`, { method: "DELETE", signal, cache: "no-store", headers: { accept: "application/json" } });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new Error(isRecord(value) && typeof value.error === "string" ? value.error : "Couldn't remove this skill from the shared library.");
  const cleanup = isRecord(value) && Array.isArray(value.cleanup) ? value.cleanup.flatMap((entry) => isRecord(entry) && typeof entry.slug === "string" ? [{ slug: entry.slug, summary: isRecord(entry.summary) ? entry.summary as SkillSyncSummary : undefined }] : []) : [];
  return { removed: isRecord(value) && value.removed === true, cleanup, library: describeSharedLibrary(isRecord(value) ? value.library : null) };
}

/**
 * Whether a provider reports an exact snapshot for this workspace, even one holding no skills: without
 * it, a list of skills cannot be told apart into what this workspace has and what the provider has everywhere.
 */
export function hasWorkspaceSnapshot(value: unknown, cwd: string | null, instanceId: string | null = null): boolean {
  if (!cwd) return false;
  return providerRecords(value).some((provider) => (!instanceId || provider.instanceId === instanceId)
    && Array.isArray(provider.workspaceSnapshots)
    && provider.workspaceSnapshots.some((snapshot) => isRecord(snapshot) && snapshot.cwd === cwd));
}

/** Where a reported skill lives: in the workspace this Bot shares, or for the provider everywhere. */
export type SkillScopeGroup = "workspace" | "global" | "unknown";
const WORKSPACE_SCOPE = /^(?:workspace|project|repo|repository)(?:$|-)/;
const GLOBAL_SCOPE = /^(?:global|user|system|plugin|plugins|machine|personal)(?:$|-)/;

/** The two scope families a provider may name, or `unknown` when it says something this view can't place. */
export function skillScopeGroup(scope: string): SkillScopeGroup {
  const normalized = scope.trim().toLowerCase().replaceAll(/[\s_]+/g, "-");
  if (WORKSPACE_SCOPE.test(normalized)) return "workspace";
  if (GLOBAL_SCOPE.test(normalized)) return "global";
  return "unknown";
}
