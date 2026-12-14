// Inherit / Enable / Disable for the skills a Bot inherits (its harness folders and the user's own), kept in
// T3 Code's per-project settings rather than in any file the harness or the user owns.
//
// T3 Code 0.1.14 and newer read `projectSettingsOverrides[projectId].disabledSkills`, a map from skill name to
// a switch: `true` turns the skill off for that project, `false` turns back on a skill T3 turned off for every
// project (`settings.disabledSkills`), and a missing name inherits. T3 merges the two ignoring case, but hands the
// harness one exact spelling (the T3-wide list's, else the project's): Codex as `skills.config` entries
// (`{ name, enabled: false }`) in the thread's config layer, Claude as `skillOverrides: { name: "off" }` in its
// flag settings, which outrank the user's and the project's settings files. Codex matches that spelling against
// the declared name, Claude against the folder, both exactly, so a switch is only offered where the folder, the
// declared name and every T3 spelling for it are the same string. A running session keeps what it started
// with; the next one T3 starts gets the change.
//
// What this does not reach, so it stays read only:
// - Claude plugin skills: Claude names them `plugin:skill`, and `skillOverrides` does not hide them.
// - A copy only Pi or Antigravity load (`.pi/…`, `.gemini/…`, Antigravity's built-ins): T3 hands them no skill
//   switch. A folder Codex shares with them (`.agents/skills`) is offered, switched for Codex (and Claude, when
//   it loads a same-named copy) only: the row says Pi and Antigravity still load it (`partial`).
// - A name spelled two ways: a folder and a declared name that differ, two copies that differ only in case, or
//   a T3 setting saved in another case. One spelling would reach some copies and not others (`name-mismatch`).
// - A name Threebot also manages (`.bot/skills`, shared library): its own switch already covers its copies,
//   and a name rule would hide those too.
// - A Bot that shares its T3 project, was adopted from an existing project, moves between machines, or lives
//   on another machine: the setting would reach a project, or a machine, that isn't only this Bot's.
// Older T3 Code has no `disabledSkills` setting: every inherited row stays read only.
//
// A switch saved while a name was offered stays in the project when its copies change (a managed copy, an
// only-Pi copy, a renamed folder or title joins it): such a row is read only, but offers Inherit to clear it
// (`clearable`), so a Disable never sticks to a name Threebot no longer lets the user change.
import type { EffectiveSkill, EffectiveSkills, Harness } from "./bot-skills-effective.mts";
import { updateProjectSettingsEntry, type ProjectSettingsCall } from "./t3-project-settings.mts";

export type InheritedSkillState = "inherit" | "enable" | "disable";
export const INHERITED_SKILL_STATES: readonly InheritedSkillState[] = ["inherit", "enable", "disable"];

/** Why no inherited skill of this Bot can be switched, or why one row can't. */
export type InheritedSkillsBlock = "t3-unsupported" | "t3-unreachable" | "no-project" | "adopted" | "shared-project" | "portable" | "remote";
export type InheritedSkillReadOnly = "managed" | "managed-copy" | "plugin" | "other-harness" | "name-mismatch" | "name-unsupported";

/** One row's project switch, as T3 holds it for this Bot's project. */
export type InheritedSkillControl = {
  /** The name the switch is saved under: the skill's declared name, or its folder when a stale switch is saved there. */
  name: string;
  state: InheritedSkillState;
  /** Turned off for every project on this machine's T3 (T3 Code's own settings), spelled exactly as this copy. */
  environmentOff: boolean;
  /** Off for the next Claude and Codex sessions T3 starts for this Bot: T3 sends a spelling this copy matches. */
  off: boolean;
  editable: boolean;
  readOnly?: InheritedSkillReadOnly;
  /** How many copies on disk share this name; the switch covers all of them. */
  copies: number;
  /** Offered, but harnesses T3 hands no switch to (Pi, Antigravity) load this name too: they keep loading it. */
  partial?: { reaches: Harness[]; untouched: Harness[] };
  /** Read only, yet this project still holds a switch for the name: Inherit, and only Inherit, clears it. */
  clearable?: true;
};

export type InheritedSkillsInfo =
  | { available: true; projectId: string }
  | { available: false; reason: InheritedSkillsBlock };

/** The harnesses T3 hands a skill switch to (T3 Code 0.1.14+). */
export const T3_SKILL_HARNESSES: readonly Harness[] = ["claude", "codex"];
/** A name T3 and both harnesses accept as written: no namespace (`plugin:skill`), no path, no spaces. */
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const isRecord = (value: unknown): value is Record<string, any> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });
const lower = (name: string) => name.toLowerCase();

/** Whether this T3 Code reads per-project skill switches: it has the T3-wide list they switch (0.1.14+). */
export function supportsProjectSkillOverrides(settings: unknown): boolean {
  return isRecord(settings) && Array.isArray(settings.disabledSkills) && (settings.projectSettingsOverrides === undefined || isRecord(settings.projectSettingsOverrides));
}

/** The project's switches, without anything that isn't a name and a boolean. */
export function projectSkillSwitches(entry: unknown): Record<string, boolean> {
  const map = isRecord(entry) ? entry.disabledSkills : undefined;
  if (!isRecord(map)) return {};
  return Object.fromEntries(Object.entries(map).filter(([name, value]) => typeof value === "boolean" && name.trim() !== ""));
}

/** Match T3's mergeProjectDisabledSkills in key order. Enable removes a name, so a later
 * Disable can change the spelling that reaches a case-sensitive runtime. */
function mergedRules(settings: unknown, switches: Record<string, boolean>) {
  type Rule = { spellings: Set<string>; state: InheritedSkillState; global?: string; sent?: string };
  const rules = new Map<string, Rule>();
  const ensure = (name: string) => {
    const key = lower(name);
    const rule: Rule = rules.get(key) ?? { spellings: new Set<string>(), state: "inherit" };
    rule.spellings.add(name);
    rules.set(key, rule);
    return rule;
  };
  if (isRecord(settings) && Array.isArray(settings.disabledSkills)) {
    for (const name of settings.disabledSkills) {
      if (typeof name !== "string") continue;
      const rule = ensure(name);
      rule.global = rule.sent = name;
    }
  }
  for (const [name, disabled] of Object.entries(switches)) {
    const rule = ensure(name);
    rule.state = disabled ? "disable" : "enable";
    if (disabled) rule.sent ??= name;
    else delete rule.sent;
  }
  return rules;
}

/** Whether the switches hold exactly this state for this spelling: one key, spelled as asked, or none for Inherit. */
function holdsExactly(switches: Record<string, boolean>, name: string, state: InheritedSkillState): boolean {
  const keys = Object.keys(switches).filter((key) => lower(key) === lower(name));
  if (state === "inherit") return keys.length === 0;
  return keys.length === 1 && keys[0] === name && switches[name] === (state === "disable");
}

/** The switches with this name set to `state`, every other name (and its case) untouched. */
export function nextProjectSkillSwitches(switches: Record<string, boolean>, name: string, state: InheritedSkillState): Record<string, boolean> {
  const next = Object.fromEntries(Object.entries(switches).filter(([key]) => lower(key) !== lower(name)));
  if (state === "disable") next[name] = true;
  if (state === "enable") next[name] = false;
  return next;
}

/** Why one copy's name can't be trusted to match the spelling T3 sends, or null when it can. */
function copyReadOnly(skill: EffectiveSkill): "name-mismatch" | "name-unsupported" | null {
  // Codex matches the declared name and Claude the folder, exactly: when the two differ, even in case, one
  // spelling can't reach both.
  if (skill.title !== skill.slug) return "name-mismatch";
  return SKILL_NAME.test(skill.title) ? null : "name-unsupported";
}

/** Copies T3 could take for one another (the same declared name or folder, ignoring case), one group each. */
function nameGroups(copies: readonly EffectiveSkill[]): Map<EffectiveSkill, EffectiveSkill[]> {
  const parent = new Map<string, string>();
  const root = (key: string) => {
    let node = key;
    while (parent.has(node)) node = parent.get(node)!;
    if (key !== node) parent.set(key, node);
    return node;
  };
  for (const copy of copies) {
    const title = root(lower(copy.title)), slug = root(lower(copy.slug));
    if (title !== slug) parent.set(title, slug);
  }
  const groups = new Map<string, EffectiveSkill[]>();
  for (const copy of copies) {
    const key = root(lower(copy.slug));
    const group = groups.get(key) ?? [];
    group.push(copy);
    groups.set(key, group);
  }
  return new Map(copies.map((copy) => [copy, groups.get(root(lower(copy.slug)))!]));
}

const reachedByT3 = (harness: Harness) => T3_SKILL_HARNESSES.includes(harness);

/** Why a group of same-named copies can't take one project switch, or null when it can. */
function groupReadOnly(copies: readonly EffectiveSkill[]): InheritedSkillReadOnly | null {
  if (copies.some((copy) => copy.enforcement === "enforced")) return "managed-copy";
  // Every copy must be loaded by Claude or Codex: a copy only Pi or Antigravity load gets nothing from T3.
  if (copies.some((copy) => copy.origin === "project" || !copy.harnesses.some(reachedByT3))) return "other-harness";
  return null;
}

/** Who the switch reaches and who keeps loading the name, when some harness that loads it takes no switch. */
function groupPartial(copies: readonly EffectiveSkill[]): InheritedSkillControl["partial"] {
  const loading = new Set(copies.flatMap((copy) => copy.harnesses));
  const untouched = [...loading].filter((harness) => !reachedByT3(harness));
  return untouched.length === 0 ? undefined : { reaches: T3_SKILL_HARNESSES.filter((harness) => loading.has(harness)), untouched };
}

/**
 * The project switch for every row of a Bot's effective list. `settings` is the T3 settings read for the
 * Bot's own machine, `entry` its project's entry there. Plugin copies are left out of name groups: Claude
 * names them `plugin:skill`, so they never share a name with a folder skill.
 */
export function inheritedSkillControls(effective: EffectiveSkills, settings: unknown, entry: unknown): Map<EffectiveSkill, InheritedSkillControl> {
  const switches = projectSkillSwitches(entry);
  const all = [...effective.skills, ...effective.shadowed];
  const groups = nameGroups(all.filter((copy) => copy.origin !== "plugin"));
  const rules = mergedRules(settings, switches);
  const saved = (name: string) => SKILL_NAME.test(name) && (rules.get(lower(name))?.state ?? "inherit") !== "inherit";
  const controls = new Map<EffectiveSkill, InheritedSkillControl>();
  for (const copy of all) {
    const plugin = copy.origin === "plugin";
    const group = groups.get(copy) ?? [copy];
    // A title renamed after a switch was saved leaves the switch under the folder name: shown there, so it clears.
    const name = copy.title !== copy.slug && !saved(copy.title) && saved(copy.slug) ? copy.slug : copy.title;
    // A row whose name T3 could hold shows the switch saved for it, read only or not, so a stale one is visible.
    const rule = !plugin && SKILL_NAME.test(name) ? rules.get(lower(name)) : undefined;
    const state = rule?.state ?? "inherit";
    const exact = !plugin && copy.title === name && copy.slug === name;
    const environmentOff = exact && rule?.global === name;
    const off = exact && rule?.sent === name;
    const caseConflict = group.some(member => member.title !== name || member.slug !== name)
      || (rule && (rule.spellings.size > 1 || !rule.spellings.has(name)));
    const readOnly: InheritedSkillReadOnly | null = plugin ? "plugin"
      : copy.enforcement === "enforced" ? "managed"
      : copyReadOnly(copy) ?? groupReadOnly(group) ?? (caseConflict ? "name-mismatch" : null);
    const partial = readOnly === null ? groupPartial(group) : undefined;
    controls.set(copy, {
      name,
      state,
      environmentOff,
      off,
      editable: readOnly === null,
      ...(readOnly ? { readOnly } : {}),
      copies: group.length,
      ...(partial ? { partial } : {}),
      ...(readOnly && state !== "inherit" ? { clearable: true as const } : {}),
    });
  }
  return controls;
}

/** The Bot facts that decide whether its T3 project is its own, on the machine reading its files. */
export type InheritedSkillsBot = {
  slug: string;
  projectId: string | null;
  adopted: boolean;
  environmentId: string;
  activeEnvironmentId?: string;
  placements?: Record<string, { environmentId: string; projectId: string }>;
};

/**
 * Whether this Bot's inherited skills can take a project switch here: a dedicated project (not adopted, no
 * other Bot on it, no placement elsewhere) on the machine that hosts it, which is the machine whose folders
 * the effective list was read from. `bots` is every Bot this gateway knows.
 */
export function inheritedSkillsTarget(bot: InheritedSkillsBot, bots: readonly InheritedSkillsBot[], thisMachine: (environmentId: string | null | undefined) => boolean): InheritedSkillsInfo {
  const hostedOn = bot.activeEnvironmentId ?? bot.environmentId ?? "local";
  if (!thisMachine(hostedOn)) return { available: false, reason: "remote" };
  if (!bot.projectId) return { available: false, reason: "no-project" };
  if (bot.adopted) return { available: false, reason: "adopted" };
  // A Bot placed on another machine too has a project there: a switch here wouldn't follow it.
  const placements = Object.values(bot.placements ?? {});
  if (placements.some((placement) => !thisMachine(placement?.environmentId) || (placement?.projectId && placement.projectId !== bot.projectId))) return { available: false, reason: "portable" };
  const projectsOf = (other: InheritedSkillsBot) => [other.projectId, ...Object.values(other.placements ?? {}).map((placement) => placement?.projectId)].filter(Boolean);
  if (bots.some((other) => other.slug !== bot.slug && projectsOf(other).includes(bot.projectId))) return { available: false, reason: "shared-project" };
  return { available: true, projectId: bot.projectId };
}

/**
 * Sets one name's switch in the Bot's project on its own machine: the project's `disabledSkills` key only,
 * every other key of the entry sent back as read, and no other project and no T3-wide setting in the patch.
 * Answers the state T3 saved; refuses when this T3 can't hold the switch or didn't keep it.
 */
export async function setInheritedSkillState({ call, environmentId, projectId, name, state }: {
  call: ProjectSettingsCall;
  environmentId: string;
  projectId: string;
  name: string;
  state: InheritedSkillState;
}): Promise<InheritedSkillState> {
  if (!SKILL_NAME.test(name)) throw failure("This skill's name can't be switched per Bot.");
  if (!INHERITED_SKILL_STATES.includes(state)) throw failure("Choose Inherit, Enable or Disable.");
  const result = await updateProjectSettingsEntry<InheritedSkillState>({
    call,
    environmentId,
    projectId,
    writeFailure: "T3 Code didn't save this Bot's skill setting.",
    change: (settings, current) => {
      if (!settings) throw failure("T3 Code didn't answer. Try again in a moment.", 503);
      if (!supportsProjectSkillOverrides(settings)) throw failure("This T3 Code can't switch skills per project. Update T3 Code to 0.1.14 or newer.", 409);
      const switches = projectSkillSwitches(current);
      // A key saved in another case is not this switch: T3 would send that spelling, so it is rewritten.
      if (holdsExactly(switches, name, state)) return { write: false, value: state };
      const next = nextProjectSkillSwitches(switches, name, state);
      // Every other key of the entry (MCP servers, models, other skills' switches) goes back as read.
      const entry: Record<string, any> = { ...current };
      if (Object.keys(next).length > 0) entry.disabledSkills = next;
      else delete entry.disabledSkills;
      return { write: true, entry, value: state };
    },
  });
  if (!result.written) return result.value!;
  // T3 answers the saved settings; check the switch is what was asked, so a T3 that drops it isn't reported as done.
  const saved = result.saved ?? (await call(environmentId, "server.getSettings", {}).catch(() => null));
  const savedEntry = isRecord(saved?.projectSettingsOverrides) ? saved.projectSettingsOverrides[projectId] : undefined;
  if (!isRecord(saved) || !holdsExactly(projectSkillSwitches(savedEntry), name, state)) {
    throw failure("T3 Code didn't keep this Bot's skill setting. Update T3 Code to 0.1.14 or newer.", 502);
  }
  return state;
}
