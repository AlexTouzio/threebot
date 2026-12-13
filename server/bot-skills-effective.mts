// The skills a new session for one Bot will load, and where each one comes from.
//
// Every harness reads its own folders (docs/harnesses.md), so a Bot's workspace can hold a skill one
// harness loads and another never sees, and the harness's own user-level folders are loaded for every
// Bot that harness serves. Reading only: nothing here writes to the disk.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SKILL_FILE_MAX_BYTES, parseSkillFrontmatter } from "./bot-skills.mts";
import { CANONICAL_SKILL_ROOT } from "./bot-archive.mts";

export const HARNESS_LIST = ["claude", "codex", "pi", "antigravity"] as const;
export type Harness = (typeof HARNESS_LIST)[number];

/** Which harness reads which folder inside a Bot's workspace. */
export const HARNESS_WORKSPACE_SKILLS: Record<Harness, readonly string[]> = {
  claude: [".claude/skills"],
  codex: [".agents/skills", ".codex/skills"],
  pi: [".agents/skills", ".pi/skills"],
  antigravity: [".agents/skills"],
};

/** The harness's own user-level folders, relative to the user's home: loaded for every Bot it serves. */
export const HARNESS_USER_SKILLS: Record<Harness, readonly string[]> = {
  claude: [".claude/skills"],
  codex: [".agents/skills", ".codex/skills"],
  pi: [".agents/skills", ".pi/agent/skills"],
  antigravity: [".agents/skills", ".gemini/skills", ".gemini/config/skills"],
};

/** Skills the harness ships with: read-only, and not the Bot's or the user's to turn off. */
export const HARNESS_DEFAULT_SKILLS: Record<Harness, readonly string[]> = {
  claude: [],
  codex: [],
  pi: [],
  antigravity: [".gemini/antigravity/builtin/skills", ".gemini/antigravity-cli/builtin/skills"],
};

/** Where a harness keeps installed plugins, whose `skills/` folders it also loads. */
export const HARNESS_PLUGIN_ROOTS: Record<Harness, readonly string[]> = {
  claude: [".claude/plugins"],
  codex: [],
  pi: [],
  antigravity: [],
};

/** Where a skill came from, in the order a harness resolves a name it finds twice. */
export type SkillOrigin = "bot" | "shared" | "project" | "user" | "plugin" | "harness";

/**
 * `enforced` is a copy Threebot owns: leaving it out of the Bot's folders stops that Bot loading it.
 * `suggested` is a skill the harness loads for every Bot it serves, so Threebot can only recommend.
 */
export type SkillEnforcement = "enforced" | "suggested";

export type EffectiveSkill = {
  slug: string;
  title: string;
  description: string;
  origin: SkillOrigin;
  /** The folder it was read from: workspace-relative, or `~/…` for the user's own folders. */
  source: string;
  /** The harnesses that load this copy. */
  harnesses: Harness[];
  enforcement: SkillEnforcement;
  /** Turned off for this Bot by its owner. Only ever true for an enforced copy. */
  disabled: boolean;
  /** For a copy another source replaced everywhere: the folder that won instead. */
  shadowedBy?: string;
};

export type EffectiveSkills = {
  skills: EffectiveSkill[];
  /** Copies a higher-precedence skill of the same name replaces, so no new session loads them. */
  shadowed: EffectiveSkill[];
  /** Some folder could not be listed, so this list may not be the whole story. */
  incomplete: boolean;
};

export type EffectiveSkillsOptions = {
  workspaceRoot: string;
  /** An adopted Bot lives in an existing project folder: its loose harness skills are the project's. */
  adopted?: boolean;
  /** Shared-library skills this Bot enables, already read by the caller. */
  shared?: readonly { slug: string; title: string; description: string }[];
  /** Slugs this Bot's owner turned off; only enforced copies can be turned off. */
  disabled?: readonly string[];
  home?: string;
  plugins?: boolean;
};

const HARNESSES: readonly Harness[] = HARNESS_LIST;
/** Origins a Bot-owned copy can replace for this Bot while the harness still loads them elsewhere. */
const REPORTABLE_SHADOWS: readonly SkillOrigin[] = ["project", "user", "plugin", "harness"];
const MAX_PLUGIN_DEPTH = 5;
const MAX_PLUGIN_DIRS = 200;

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const isSlug = (name: string) => !name.startsWith(".") && name !== "node_modules";

/** One `SKILL.md`, read the way the Skills view reads it: a small YAML headline and nothing more. */
async function readSkillHeadline(dir: string, slug: string): Promise<{ title: string; description: string } | null> {
  const file = path.join(dir, slug, "SKILL.md");
  try {
    if (!(await fs.stat(file)).isFile()) return null;
    const handle = await fs.open(file, "r");
    try {
      const { size } = await handle.stat();
      const bytes = Buffer.alloc(Math.min(size, SKILL_FILE_MAX_BYTES));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const declared = parseSkillFrontmatter(bytes.subarray(0, bytesRead).toString("utf8"));
      return { title: declared.name ?? slug, description: declared.description ?? "" };
    } finally {
      await handle.close().catch(() => {});
    }
  } catch {
    return null;
  }
}

type Scan = { skills: { slug: string; title: string; description: string }[]; incomplete: boolean };

/** The skills in one folder: direct children holding a readable `SKILL.md`, and whether listing failed. */
async function listSkills(dir: string): Promise<Scan> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    return { skills: [], incomplete: !isMissing(error) };
  }
  const skills: Scan["skills"] = [];
  let incomplete = false;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!isSlug(entry.name)) continue;
    if (entry.isSymbolicLink() || entry.isDirectory()) {
      const headline = await readSkillHeadline(dir, entry.name);
      // A folder without a SKILL.md is not a skill; one whose SKILL.md cannot be read may be.
      if (headline) skills.push({ slug: entry.name, ...headline });
      else if (!entry.isSymbolicLink()) incomplete = true;
      continue;
    }
  }
  return { skills, incomplete };
}

/** Every `skills/` folder under a plugin root, where a harness looks for the skills a plugin ships. */
async function pluginSkillDirs(root: string): Promise<string[]> {
  const found: string[] = [];
  let frontier = [root];
  for (let depth = 0; depth < MAX_PLUGIN_DEPTH && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const dir of frontier) {
      if (found.length >= MAX_PLUGIN_DIRS) return found;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const child = path.join(dir, entry.name);
        if (entry.name === "skills") found.push(child);
        else next.push(child);
      }
    }
    frontier = next;
  }
  return found;
}

const homePath = (home: string, relative: string) => path.join(home, ...relative.split("/"));
const displayHomePath = (relative: string, slug: string) => `~/${relative}/${slug}`;

/** One copy of a skill on disk, and the harnesses that would load it from that folder. */
type Copy = {
  slug: string;
  title: string;
  description: string;
  origin: SkillOrigin;
  source: string;
  harnesses: Harness[];
  enforcement: SkillEnforcement;
};

/** Reads each folder once, however many harnesses share it, and hands every skill it holds to `add`. */
async function collect(harnessFolders: Record<Harness, readonly string[]>, base: (relative: string) => string, origin: SkillOrigin, enforcement: SkillEnforcement, add: (copy: Copy, harnesses: readonly Harness[]) => void) {
  let incomplete = false;
  const folders = [...new Set(HARNESSES.flatMap((harness) => harnessFolders[harness]))];
  for (const folder of folders) {
    const scan = await listSkills(base(folder));
    if (scan.incomplete) incomplete = true;
    if (scan.skills.length === 0) continue;
    const harnesses = HARNESSES.filter((entry) => harnessFolders[entry].includes(folder));
    for (const skill of scan.skills) add({ ...skill, origin, source: folder, harnesses: [...harnesses], enforcement }, harnesses);
  }
  return incomplete;
}

/**
 * Rows group by origin, folder and declared name: two folders of one origin that declare different names (a
 * Claude `deploy` and a Codex `prod-deploy`) stay two rows, each with its own title and source. A turned-off
 * copy keeps its own row so a surviving copy is never hidden.
 */
const rowKey = (copy: { origin: SkillOrigin; slug: string; title: string }, off = false) => `${copy.origin}\u0000${copy.slug}\u0000${copy.title}${off ? "\u0000off" : ""}`;

/**
 * Every skill a new session for this Bot loads, by the folders its harnesses read.
 *
 * A name is resolved for each harness separately, because each harness reads its own folders: a
 * Claude-only workspace copy does not hide the user's copy that Codex, Pi and Antigravity load. Within
 * one harness the first source wins (the Bot's canonical folder over the shared library over the Bot's
 * own harness folders over the user's, then plugins, then what the harness ships with), and a copy
 * turned off for this Bot does not win at all, so the inherited copy behind it shows through.
 */
export async function resolveEffectiveSkills(options: EffectiveSkillsOptions): Promise<EffectiveSkills> {
  const { workspaceRoot } = options;
  const home = options.home ?? os.homedir();
  const disabled = new Set(options.disabled ?? []);
  const copies: Copy[] = [];
  const shadowed: EffectiveSkill[] = [];
  let incomplete = false;
  // A workspace that is gone or unreadable is not a Bot with no skills: the list may not be the whole story.
  try {
    if (!(await fs.stat(workspaceRoot)).isDirectory()) return { skills: [], shadowed: [], incomplete: true };
  } catch {
    return { skills: [], shadowed: [], incomplete: true };
  }

  // The Bot's own canonical folder first: Threebot projects it into every harness folder it manages.
  const canonical = await listSkills(path.join(workspaceRoot, ...CANONICAL_SKILL_ROOT.split("/")));
  if (canonical.incomplete) incomplete = true;
  for (const skill of canonical.skills) {
    copies.push({ ...skill, origin: "bot", source: `${CANONICAL_SKILL_ROOT}/${skill.slug}`, harnesses: [...HARNESSES], enforcement: "enforced" });
  }

  // The shared library, one entry per skill this Bot enables.
  for (const skill of options.shared ?? []) {
    copies.push({ ...skill, origin: "shared", source: "shared library", harnesses: [...HARNESSES], enforcement: "enforced" });
  }

  // The Bot's workspace harness folders, then the user's own, then plugins, then harness built-ins.
  const workspaceOrigin: SkillOrigin = options.adopted ? "project" : "bot";
  incomplete = await collect(HARNESS_WORKSPACE_SKILLS, (folder) => path.join(workspaceRoot, ...folder.split("/")), workspaceOrigin, "suggested", (copy) => { copies.push(copy); }) || incomplete;
  incomplete = await collect(HARNESS_USER_SKILLS, (folder) => homePath(home, folder), "user", "suggested", (copy) => { copies.push({ ...copy, source: displayHomePath(copy.source, copy.slug) }); }) || incomplete;

  if (options.plugins !== false) {
    for (const harness of HARNESSES) {
      for (const relative of HARNESS_PLUGIN_ROOTS[harness]) {
        for (const dir of await pluginSkillDirs(homePath(home, relative))) {
          const scan = await listSkills(dir);
          if (scan.incomplete) incomplete = true;
          for (const skill of scan.skills) {
            copies.push({ ...skill, origin: "plugin", source: `~/${path.relative(home, dir).split(path.sep).join("/")}`, harnesses: [harness], enforcement: "suggested" });
          }
        }
      }
    }
  }

  for (const harness of HARNESSES) {
    for (const relative of HARNESS_DEFAULT_SKILLS[harness]) {
      const scan = await listSkills(homePath(home, relative));
      if (scan.incomplete) incomplete = true;
      for (const skill of scan.skills) {
        copies.push({ ...skill, origin: "harness", source: `~/${relative}`, harnesses: [harness], enforcement: "suggested" });
      }
    }
  }

  // One winner per harness and name, in the order the copies were collected (that order is the precedence).
  const winners = new Map<string, Copy>();
  for (const copy of copies) {
    // A skill turned off for this Bot is not a candidate, so whatever the harness would load instead wins.
    if (copy.enforcement === "enforced" && disabled.has(copy.slug)) continue;
    for (const harness of copy.harnesses) {
      const key = `${harness}\u0000${copy.slug}`;
      if (!winners.has(key)) winners.set(key, copy);
    }
  }

  const rows = new Map<string, EffectiveSkill>();
  for (const copy of copies) {
    const isOff = copy.enforcement === "enforced" && disabled.has(copy.slug);
    const key = rowKey(copy, isOff);
    if (isOff) {
      // Still a row, so the owner can turn it back on: the harnesses it would cover are what turning it on gives back.
      const existing = rows.get(key);
      if (existing) existing.harnesses = [...new Set([...existing.harnesses, ...copy.harnesses])];
      else rows.set(key, { ...copy, disabled: true });
      continue;
    }
    const won = copy.harnesses.filter((harness) => winners.get(`${harness}\u0000${copy.slug}`) === copy);
    if (won.length > 0) {
      // One name from one origin is one row, however many of its folders load it.
      const existing = rows.get(key);
      if (existing) existing.harnesses = [...new Set([...existing.harnesses, ...won])];
      else rows.set(key, { ...copy, harnesses: won, disabled: false });
      continue;
    }
    // A copy another source replaced everywhere it was loaded: reported, never silently dropped.
    if (!REPORTABLE_SHADOWS.includes(copy.origin)) continue;
    const winner = winners.get(`${copy.harnesses[0]}\u0000${copy.slug}`);
    shadowed.push({ ...copy, disabled: false, ...(winner ? { shadowedBy: winner.source } : {}) });
  }

  const skills = [...rows.values()].sort((a, b) => a.slug.localeCompare(b.slug) || a.origin.localeCompare(b.origin) || a.source.localeCompare(b.source));
  return { skills, shadowed: shadowed.sort((a, b) => a.slug.localeCompare(b.slug)), incomplete };
}
