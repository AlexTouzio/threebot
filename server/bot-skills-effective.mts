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
/** One name in two folders of the same origin is one skill, unless the origin keeps copies apart. */
const MERGEABLE_ORIGINS: readonly SkillOrigin[] = ["bot", "project", "shared", "user"];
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

/** Reads each folder once, however many harnesses share it, and hands every skill it holds to `add`. */
async function collect(options: EffectiveSkillsOptions, harnessFolders: Record<Harness, readonly string[]>, base: (relative: string) => string, origin: SkillOrigin, enforcement: SkillEnforcement, add: (skill: Omit<EffectiveSkill, "disabled">, harnesses: readonly Harness[]) => void) {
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
 * Every skill a new session for this Bot loads, by the folders its harnesses read, with the first
 * source of a name winning over the rest (a Bot skill over the shared library, a workspace copy over
 * the user's own, a plugin over the harness's built-ins).
 */
export async function resolveEffectiveSkills(options: EffectiveSkillsOptions): Promise<EffectiveSkills> {
  const { workspaceRoot } = options;
  const home = options.home ?? os.homedir();
  const enforced = options.disabled ?? [];
  const seen = new Map<string, EffectiveSkill>();
  const shadowed: EffectiveSkill[] = [];
  let incomplete = false;
  // A workspace that is gone or unreadable is not a Bot with no skills: the list may not be the whole story.
  try {
    if (!(await fs.stat(workspaceRoot)).isDirectory()) return { skills: [], shadowed: [], incomplete: true };
  } catch {
    return { skills: [], shadowed: [], incomplete: true };
  }

  const add = (skill: { slug: string; title: string; description: string; origin: SkillOrigin; source: string; harnesses: Harness[]; enforcement: SkillEnforcement }, harnesses: readonly Harness[] = skill.harnesses) => {
    const existing = seen.get(skill.slug);
    if (existing) {
      // The same Bot-owned name in two workspace folders is one skill its harnesses both read.
      const mergeable = existing.origin === skill.origin && existing.enforcement === skill.enforcement && MERGEABLE_ORIGINS.includes(skill.origin);
      if (mergeable) {
        existing.harnesses = [...new Set([...existing.harnesses, ...harnesses])];
        return;
      }
      // A copy of the Bot's own skill in a harness folder is its projection, not a second origin.
      if (existing.origin === skill.origin) return;
      // Only a source the user can actually find and change is worth reporting as replaced.
      if (REPORTABLE_SHADOWS.includes(skill.origin)) shadowed.push({ ...skill, harnesses: [...harnesses], disabled: false });
      return;
    }
    const entry: EffectiveSkill = { ...skill, harnesses: [...harnesses], disabled: false };
    if (entry.enforcement === "enforced" && enforced.includes(entry.slug)) entry.disabled = true;
    seen.set(entry.slug, entry);
  };

  // The Bot's own canonical folder: Threebot projects it into every harness folder it manages.
  const canonical = await listSkills(path.join(workspaceRoot, ...CANONICAL_SKILL_ROOT.split("/")));
  if (canonical.incomplete) incomplete = true;
  for (const skill of canonical.skills) {
    add({ ...skill, origin: "bot", source: `${CANONICAL_SKILL_ROOT}/${skill.slug}`, harnesses: [...HARNESSES], enforcement: "enforced" });
  }

  // The shared library, one entry per skill this Bot enables.
  for (const skill of options.shared ?? []) {
    if (seen.has(skill.slug)) {
      shadowed.push({ ...skill, origin: "shared", source: "shared library", harnesses: [...HARNESSES], enforcement: "enforced", disabled: false });
      continue;
    }
    add({ ...skill, origin: "shared", source: "shared library", harnesses: [...HARNESSES], enforcement: "enforced" });
  }

  // The Bot's workspace harness folders, minus the copies already counted above.
  const workspaceOrigin: SkillOrigin = options.adopted ? "project" : "bot";
  incomplete = await collect(options, HARNESS_WORKSPACE_SKILLS, (folder) => path.join(workspaceRoot, ...folder.split("/")), workspaceOrigin, "suggested", add) || incomplete;

  // The user's own folders: every Bot that harness serves loads them.
  incomplete = await collect(options, HARNESS_USER_SKILLS, (folder) => homePath(home, folder), "user", "suggested", (skill, harnesses) => add({ ...skill, source: displayHomePath(skill.source, skill.slug) }, harnesses)) || incomplete;

  // Plugins, which a harness loads on top of its user folders.
  if (options.plugins !== false) {
    for (const harness of HARNESSES) {
      for (const relative of HARNESS_PLUGIN_ROOTS[harness]) {
        for (const dir of await pluginSkillDirs(homePath(home, relative))) {
          const scan = await listSkills(dir);
          if (scan.incomplete) incomplete = true;
          for (const skill of scan.skills) {
            add({ ...skill, origin: "plugin", source: `~/${path.relative(home, dir).split(path.sep).join("/")}`, harnesses: [harness], enforcement: "suggested" }, [harness]);
          }
        }
      }
    }
  }

  // Skills the harness ships with: present in every session, and outside Threebot's control.
  for (const harness of HARNESSES) {
    for (const relative of HARNESS_DEFAULT_SKILLS[harness]) {
      const scan = await listSkills(homePath(home, relative));
      if (scan.incomplete) incomplete = true;
      for (const skill of scan.skills) {
        add({ ...skill, origin: "harness", source: `~/${relative}`, harnesses: [harness], enforcement: "suggested" }, [harness]);
      }
    }
  }

  const skills = [...seen.values()].sort((a, b) => a.slug.localeCompare(b.slug) || a.origin.localeCompare(b.origin));
  return { skills, shadowed: shadowed.sort((a, b) => a.slug.localeCompare(b.slug)), incomplete };
}
