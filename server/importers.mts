// Bring tools and Bots over from other agents:
//
// - MCP servers your agents already use (Claude, Codex, Cursor, Grok Build, OpenCode), as T3 lists them in
//   `tools.agentMcpServers`. Each becomes a plan: a free name, the values the user must type, the `${ENV}`
//   names it reads, and a warning for the deprecated SSE transport.
// - OpenClaw workspaces (`SOUL.md` → instructions, `MEMORY.md` and `memory/` → memory, `skills/` → skills) and
//   Hermes Agent homes (`~/.hermes` plus every `~/.hermes/profiles/<name>`: `SOUL.md`, memories and skills),
//   read from disk with a preview first.
//
// The filesystem readers are careful: the folder must sit under an allowed root (the home folder by default),
// every link is skipped (a link can point anywhere), each file is re-checked to be inside the folder after
// resolving, and sizes and counts are capped. Files that usually hold secrets (`.env`, `auth.json`, `*.db`,
// `credentials*`, keys) are never read, wherever they sit. Nothing is written until the user picks what to import.

import { constants, type Dirent } from "node:fs";
import { lstat, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validServerName, type McpServerInput, type McpValueInput } from "./mcp-servers.mts";
import type { AgentMcpServerImport } from "./t3-extended-rpc.mts";

// ---------- MCP servers from other agents ----------

const RESERVED_NAMES = new Set(["t3-code", "t3-code-direct", "bot"]);

/**
 * A server name T3 accepts that no existing server has: lowercase letters, digits, - and _, starting with a
 * letter, up to 48 characters, with `-2`, `-3`, … added until it's free.
 */
export function suggestMcpServerName(raw: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  let base = raw.toLowerCase().normalize("NFKD").replace(/[^\x00-\x7f]/g, "").replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+/g, "-").replace(/-$/, "");
  if (!base) base = "mcp";
  base = base.slice(0, 48);
  const free = (name: string) => validServerName(name) && !used.has(name) && !RESERVED_NAMES.has(name);
  if (free(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`;
    const name = base.slice(0, 48 - suffix.length).replace(/-$/, "") + suffix;
    if (free(name)) return name;
  }
  throw new Error("No free server name.");
}

export type AgentMcpImportPlan = {
  key: string;
  agent: string;
  originalName: string;
  /** The name it would be saved under: free among existing servers and the other plans. */
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  valuesToEnter: string[];
  envReferences: string[];
  warnings: string[];
};

const AGENT_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", cursor: "Cursor", grok: "Grok Build", opencode: "OpenCode" };
export const agentLabel = (agent: string) => AGENT_LABELS[agent] ?? agent;

/** Plans for each server found, named so none collides with an existing server or another plan. */
export function planAgentMcpImports(found: readonly AgentMcpServerImport[], existingNames: Iterable<string>): AgentMcpImportPlan[] {
  const taken = new Set(existingNames);
  const seen = new Set<string>();
  const plans: AgentMcpImportPlan[] = [];
  for (const server of found) {
    // The same server in two agents (same command or address) is offered once.
    const identity = server.transport === "stdio" ? `stdio:${server.command} ${(server.args ?? []).join(" ")}` : `http:${server.url}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const name = suggestMcpServerName(server.name, taken);
    taken.add(name);
    const warnings: string[] = [];
    if (server.transport === "sse") warnings.push("This server uses the deprecated SSE transport. It's imported as HTTP; if it doesn't connect, ask its maker for the Streamable HTTP address.");
    if (server.envReferences.length) warnings.push(`Reads ${server.envReferences.map((env) => `\${${env}}`).join(", ")} from the environment T3 Code runs in.`);
    plans.push({
      key: `${server.agent}:${server.name}`, agent: server.agent, originalName: server.name, name,
      transport: server.transport === "stdio" ? "stdio" : "http",
      ...(server.command ? { command: server.command } : {}), ...(server.args ? { args: server.args } : {}), ...(server.url ? { url: server.url } : {}),
      valuesToEnter: server.valuesToEnter, envReferences: server.envReferences, warnings,
    });
  }
  return plans;
}

/**
 * The server to save for a plan. Each value the user typed goes in as a secret (env for stdio, headers for
 * HTTP); a value left empty is an error, since the server wouldn't start without it.
 */
export function planToServerInput(plan: AgentMcpImportPlan, values: Record<string, unknown> = {}): McpServerInput {
  const entered: Record<string, McpValueInput> = {};
  for (const name of plan.valuesToEnter) {
    const value = values[name];
    if (typeof value !== "string" || !value.trim()) throw Object.assign(new Error(`Enter ${name} for ${plan.name}.`), { status: 400 });
    entered[name] = { secret: value.trim() };
  }
  if (plan.transport === "stdio") return { enabled: true, command: plan.command ?? "", args: plan.args ?? [], env: entered };
  return { enabled: true, url: plan.url ?? "", headers: entered };
}

// ---------- OpenClaw & Hermes workspaces ----------

export type WorkspaceSource = "openclaw" | "hermes";
export type ImportedFile = { name: string; text: string };
export type ImportSkip = { path: string; reason: "link" | "outside" | "too-large" | "unsupported" | "limit" | "unreadable" | "secret" };
export type ImportedBotDraft = {
  /** Stable within one preview: the bot's folder relative to the root. */
  key: string;
  name: string;
  instructions: string;
  memory: ImportedFile[];
  skills: ImportedFile[];
  color: string | null;
  /** Files this Bot had that the preview left out, and how many of them were memory or skills. */
  skipped: ImportSkip[];
  skippedTruncated?: boolean;
  skippedMemory: number;
  skippedSkills: number;
};
export type WorkspacePreview = { source: WorkspaceSource; root: string; bots: ImportedBotDraft[]; skipped: ImportSkip[]; skippedTruncated?: boolean };
/** Only read the Bots picked for an import, so the budget isn't spent on the ones left out. */
export type WorkspaceOptions = { keys?: readonly string[] };

export const IMPORT_LIMITS = { fileBytes: 256 * 1024, totalBytes: 4 * 1024 * 1024, files: 400, bots: 50, skipped: 500 } as const;
const TEXT_FILE = /\.(md|markdown|txt|json)$/i;
/** Names that usually hold keys, tokens or databases: never read, only reported, so they can go to the Vault. */
const SECRET_FILE = /^(?:\.env(?:\..*)?|.*\.env|auth\.json|state\.db.*|credentials.*|.*\.(?:db|db-wal|db-shm|sqlite\d?|sqlite\d?-.*|key|pem|p12|pfx|crt|keystore))$/i;
export const isSecretFileName = (name: string) => SECRET_FILE.test(name);

export function defaultWorkspaceRoot(source: WorkspaceSource, home = os.homedir()) {
  return source === "openclaw" ? path.join(home, ".openclaw", "workspace") : path.join(home, ".hermes");
}

const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });
const inside = (root: string, target: string) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** What a file left out would have been, so a Bot's counts never take a secret or an image for either. */
type SkipRead = "memory" | "skill";
type SkipNote = { skip: ImportSkip; read: SkipRead | null };

/** A reader bound to one real folder that refuses links and anything that resolves outside it. */
async function openRoot(rawRoot: string, allowedRoots: readonly string[]) {
  if (typeof rawRoot !== "string" || !path.isAbsolute(rawRoot)) throw failure("Choose a folder by its full path.");
  let root: string;
  try { root = await realpath(path.resolve(rawRoot)); } catch { throw failure("That folder doesn't exist.", 404); }
  const info = await lstat(root);
  if (!info.isDirectory()) throw failure("That isn't a folder.");
  const allowed = await Promise.all(allowedRoots.map((candidate) => realpath(candidate).catch(() => path.resolve(candidate))));
  if (!allowed.some((candidate) => inside(candidate, root))) throw failure("Import only from folders in your home folder.", 403);

  const notes: SkipNote[] = [];
  const noted = new Set<string>();
  let droppedTotal = 0, droppedMemory = 0, droppedSkills = 0, droppedLimit = 0;
  let files = 0, bytes = 0;
  const rel = (target: string) => path.relative(root, target).split(path.sep).join("/") || ".";

  /** Report an entry left out, once, at most `IMPORT_LIMITS.skipped` times for the whole preview. */
  function note(target: string, reason: ImportSkip["reason"], read: SkipRead | null = null) {
    const skip: ImportSkip = { path: rel(target), reason };
    const key = `${skip.path}\u0000${reason}`;
    if (noted.has(key)) return;
    if (notes.length >= IMPORT_LIMITS.skipped) {
      droppedTotal++;
      if (read === "memory") droppedMemory++;
      if (read === "skill") droppedSkills++;
      if (reason === "limit") droppedLimit++;
      return;
    }
    noted.add(key);
    notes.push({ skip, read });
  }

  /** Whether `target` (a path built from the root and directory entries) is a real entry inside the root. */
  async function check(target: string, kind: "file" | "dir", read: SkipRead | null = null): Promise<boolean> {
    // A folder is never one memory file or one skill, whatever it was reached for.
    const counted = kind === "file" ? read : null;
    let stats;
    try { stats = await lstat(target); } catch { return false; }
    if (stats.isSymbolicLink()) { note(target, "link", counted); return false; }
    // A folder above could have been swapped for a link: the resolved path must still be inside.
    let real: string;
    try { real = await realpath(target); } catch { note(target, "unreadable", counted); return false; }
    if (!inside(root, real)) { note(target, "outside", counted); return false; }
    if (kind === "dir") return stats.isDirectory();
    if (!stats.isFile()) return false;
    if (isSecretFileName(path.basename(target))) { note(target, "secret"); return false; }
    if (!TEXT_FILE.test(target)) { note(target, "unsupported"); return false; }
    if (stats.size > IMPORT_LIMITS.fileBytes) { note(target, "too-large", counted); return false; }
    if (files >= IMPORT_LIMITS.files || bytes + stats.size > IMPORT_LIMITS.totalBytes) { note(target, "limit", counted); return false; }
    return true;
  }

  /**
   * A file's text. The handle refuses a link swapped in since the check above, and the read is bounded by the
   * per-file cap and what's left of the whole budget, so a file that grew in between can't get past either.
   */
  async function text(target: string, read: SkipRead | null = null): Promise<string | null> {
    if (!(await check(target, "file", read))) return null;
    let handle: FileHandle | null = null;
    try {
      handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const stats = await handle.stat();
      if (!stats.isFile()) return null;
      if (stats.size > IMPORT_LIMITS.fileBytes) { note(target, "too-large", read); return null; }
      const room = Math.min(IMPORT_LIMITS.fileBytes, Math.max(0, IMPORT_LIMITS.totalBytes - bytes));
      const buffer = Buffer.alloc(room + 1);
      let length = 0;
      while (length < buffer.length) {
        const chunk = await handle.read(buffer, length, buffer.length - length, null);
        if (!chunk.bytesRead) break;
        length += chunk.bytesRead;
      }
      if (length > room) { note(target, room >= IMPORT_LIMITS.fileBytes ? "too-large" : "limit", read); return null; }
      files++; bytes += length;
      return buffer.toString("utf8", 0, length).replace(/\r\n/g, "\n");
    } catch (error) {
      note(target, (error as NodeJS.ErrnoException).code === "ELOOP" ? "link" : "unreadable", read);
      return null;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  /** Entry names in a folder inside the root, sorted; `keep` leaves out the entries not asked for. */
  async function entries(dir: string, keep?: (name: string) => boolean): Promise<{ files: string[]; dirs: string[] }> {
    if (!(await check(dir, "dir"))) return { files: [], dirs: [] };
    const out = { files: [] as string[], dirs: [] as string[] };
    let listing: Dirent[];
    try { listing = await readdir(dir, { withFileTypes: true }); } catch { return out; }
    for (const entry of listing.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      if (keep && !keep(entry.name)) continue;
      if (entry.isSymbolicLink()) { note(path.join(dir, entry.name), "link"); continue; }
      if (entry.isDirectory()) out.dirs.push(entry.name);
      else if (entry.isFile()) out.files.push(entry.name);
    }
    return out;
  }

  /** Every Markdown file in a folder (one level), as memory or skill files. */
  async function markdownIn(dir: string, read: SkipRead = "memory"): Promise<ImportedFile[]> {
    const { files: names } = await entries(dir);
    const out: ImportedFile[] = [];
    for (const name of names) {
      if (isSecretFileName(name)) { note(path.join(dir, name), "secret"); continue; }
      if (!/\.(md|markdown|txt)$/i.test(name)) { note(path.join(dir, name), "unsupported"); continue; }
      const value = await text(path.join(dir, name), read);
      if (value !== null) out.push({ name, text: value });
    }
    return out;
  }

  /** Skills: `skills/<name>/SKILL.md`, or a loose `skills/<name>.md`. */
  async function skillsIn(dir: string, read: SkipRead = "skill"): Promise<ImportedFile[]> {
    const { files: loose, dirs } = await entries(dir);
    const out: ImportedFile[] = [];
    for (const name of dirs) {
      const value = await text(path.join(dir, name, "SKILL.md"), read);
      if (value !== null) out.push({ name, text: value });
    }
    for (const name of loose.filter((n) => /\.md$/i.test(n))) {
      const value = await text(path.join(dir, name), read);
      if (value !== null) out.push({ name: name.replace(/\.md$/i, ""), text: value });
    }
    return out;
  }

  /**
   * Hermes skills: `skills/<name>/SKILL.md` and loose `skills/<name>.md` as above, plus the category folders
   * Hermes groups them in, `skills/<category>/<name>/SKILL.md` (one level). A name seen twice gets its category.
   */
  async function nestedSkillsIn(dir: string, read: SkipRead = "skill"): Promise<ImportedFile[]> {
    const { files: loose, dirs } = await entries(dir);
    const out: ImportedFile[] = [];
    const taken = new Set<string>();
    const add = (name: string, value: string, category?: string) => {
      let unique = name;
      if (taken.has(unique.toLowerCase()) && category) unique = `${category}-${name}`;
      for (let n = 2; taken.has(unique.toLowerCase()); n++) unique = `${name}-${n}`;
      taken.add(unique.toLowerCase());
      out.push({ name: unique, text: value });
    };
    for (const name of dirs) {
      const own = await text(path.join(dir, name, "SKILL.md"), read);
      if (own !== null) { add(name, own); continue; }
      for (const inner of (await entries(path.join(dir, name))).dirs) {
        const value = await text(path.join(dir, name, inner, "SKILL.md"), read);
        if (value !== null) add(inner, value, name);
      }
    }
    for (const name of loose.filter((n) => /\.md$/i.test(n))) {
      const value = await text(path.join(dir, name), read);
      if (value !== null) add(name.replace(/\.md$/i, ""), value);
    }
    return out;
  }

  type SkipMark = { notes: number; droppedTotal: number; droppedMemory: number; droppedSkills: number; droppedLimit: number };
  const mark = (): SkipMark => ({ notes: notes.length, droppedTotal, droppedMemory, droppedSkills, droppedLimit });
  const startMark = mark();

  return {
    root, rel, note, text, entries, markdownIn, skillsIn, nestedSkillsIn, mark, startMark,
    skipsSince: (from: SkipMark) => notes.slice(from.notes).map((entry) => entry.skip),
    /** How many of those skips were memory files and how many were skills, even after the list hit its cap. */
    countsSince(from: SkipMark) {
      const own = notes.slice(from.notes);
      return {
        skippedMemory: own.filter((entry) => entry.read === "memory").length + (droppedMemory - from.droppedMemory),
        skippedSkills: own.filter((entry) => entry.read === "skill").length + (droppedSkills - from.droppedSkills),
      };
    },
    /** Whether at least one skip since `from` was dropped because the list was full. */
    truncatedSince: (from: SkipMark) => droppedTotal > from.droppedTotal,
    /** Whether any skip since `from` hit the import limit, even if the retained skip list was already full. */
    hitLimitSince: (from: SkipMark) => notes.slice(from.notes).some((entry) => entry.skip.reason === "limit") || droppedLimit > from.droppedLimit,
  };
}

/** A name from `IDENTITY.md` (`Name: …` or a `# heading`), else the fallback. */
export function nameFromIdentity(identity: string | null, fallback: string): string {
  if (identity) {
    const field = /^\s*[-*]?\s*\**name\**\s*:\s*\**(.+?)\**\s*$/im.exec(identity);
    const heading = /^#\s+(.+)$/m.exec(identity);
    const name = (field?.[1] ?? heading?.[1] ?? "").trim();
    if (name && name.length <= 60) return name;
  }
  return fallback;
}

const join = (...parts: Array<string | null | undefined>) => parts.map((part) => part?.trim()).filter(Boolean).join("\n\n");

/** An OpenClaw workspace is one Bot: its soul is the instructions, its memory and skills come along. */
export async function previewOpenClaw(rawRoot: string, allowedRoots: readonly string[] = [os.homedir()], options?: WorkspaceOptions): Promise<WorkspacePreview> {
  const fs = await openRoot(rawRoot, allowedRoots);
  // The workspace is the one Bot: when it wasn't picked, there is nothing to read.
  if (options?.keys && !options.keys.includes(".")) return { source: "openclaw", root: fs.root, bots: [], skipped: [] };
  const at = (name: string) => path.join(fs.root, name);
  const soul = await fs.text(at("SOUL.md"));
  const agents = await fs.text(at("AGENTS.md"));
  const identity = await fs.text(at("IDENTITY.md"));
  const user = await fs.text(at("USER.md"));
  const memoryFile = await fs.text(at("MEMORY.md"), "memory");
  const memory = [...(memoryFile !== null ? [{ name: "MEMORY.md", text: memoryFile }] : []), ...(await fs.markdownIn(at("memory")))];
  const skills = await fs.skillsIn(at("skills"));
  const instructions = join(soul, agents, user ? `## About the user\n\n${user}` : null);
  const skipped = fs.skipsSince(fs.startMark);
  const { skippedMemory, skippedSkills } = fs.countsSince(fs.startMark);
  const truncated = fs.truncatedSince(fs.startMark);
  const bots: ImportedBotDraft[] = instructions || memory.length || skills.length
    ? [{ key: ".", name: nameFromIdentity(identity, "OpenClaw"), instructions, memory, skills, color: null, skipped, skippedMemory, skippedSkills, ...(truncated ? { skippedTruncated: true } : {}) }]
    : [];
  return { source: "openclaw", root: fs.root, bots, skipped, ...(truncated ? { skippedTruncated: true } : {}) };
}

/**
 * Hermes Agent keeps one agent per home: `~/.hermes` itself, and each profile under `~/.hermes/profiles/<name>/`
 * (same layout). Each one with something to bring becomes a Bot: `SOUL.md` (plus `IDENTITY.md` / `PERSONA.md`)
 * is its instructions; `memories/` (current Hermes), a root `MEMORY.md` / `USER.md` (older Hermes) and `memory/`
 * are its memory, each file once; `skills/` (with Hermes' category folders) are its skills. The folder picked can
 * also be one profile. `.env`, `auth.json`, `config.yaml`, `state.db` and the like are never read.
 */
export async function previewHermes(rawRoot: string, allowedRoots: readonly string[] = [os.homedir()], options?: WorkspaceOptions): Promise<WorkspacePreview> {
  const fs = await openRoot(rawRoot, allowedRoots);
  const bots: ImportedBotDraft[] = [];
  // Only the picked profiles are read, so the file budget isn't spent on the ones left out of the import.
  const wanted = options?.keys ? new Set(options.keys) : null;

  async function hermesBot(dir: string, fallbackName: string): Promise<ImportedBotDraft | null> {
    const start = fs.mark();
    const at = (...parts: string[]) => path.join(dir, ...parts);
    const soul = await fs.text(at("SOUL.md"));
    const identity = await fs.text(at("IDENTITY.md"));
    const persona = await fs.text(at("PERSONA.md"));
    const memory: ImportedFile[] = [];
    const texts = new Map<string, Set<string>>();
    const names = new Set<string>();
    const addMemory = (file: ImportedFile, from: string) => {
      // The same file kept in two places (Hermes moved MEMORY.md / USER.md into memories/): each text once,
      // and a different copy is kept beside it under a free name instead of overwriting it.
      const seen = texts.get(file.name.toLowerCase()) ?? new Set<string>();
      texts.set(file.name.toLowerCase(), seen);
      if (seen.has(file.text.trim())) return;
      seen.add(file.text.trim());
      let name = file.name;
      for (let n = 1; names.has(name.toLowerCase()); n++) name = file.name.replace(/(\.[^.]+)?$/, (ext) => `-${from}${n > 1 ? `-${n}` : ""}${ext}`);
      names.add(name.toLowerCase());
      memory.push({ name, text: file.text });
    };
    for (const file of await fs.markdownIn(at("memories"))) addMemory(file, "memories");
    for (const name of ["MEMORY.md", "USER.md"]) {
      const value = await fs.text(at(name), "memory");
      if (value !== null) addMemory({ name, text: value }, "root");
    }
    for (const file of await fs.markdownIn(at("memory"))) addMemory(file, "memory");
    const skills = await fs.nestedSkillsIn(at("skills"));
    const instructions = join(soul, identity ? `## Identity\n\n${identity}` : null, persona ? `## Persona\n\n${persona}` : null);
    const skipped = fs.skipsSince(start);
    const draft = (instructions: string, memory: ImportedFile[], skills: ImportedFile[]): ImportedBotDraft => ({
      key: fs.rel(dir), name: nameFromIdentity(identity, fallbackName.slice(0, 60)), instructions, memory, skills, color: null,
      skipped, ...fs.countsSince(start), ...(fs.truncatedSince(start) ? { skippedTruncated: true } : {}),
    });
    if (instructions || memory.length || skills.length) return draft(instructions, memory, skills);
    // A profile the budget emptied is still offered, emptied: picked alone, it gets the whole budget.
    return fs.hitLimitSince(start) ? draft("", [], []) : null;
  }

  // The home itself: "Hermes", or the profile's name when the folder picked is one profile. Picking the
  // `profiles` folder itself imports each profile in it.
  const pickedProfiles = path.basename(fs.root) === "profiles";
  if (!pickedProfiles && (!wanted || wanted.has("."))) {
    const inProfiles = path.basename(path.dirname(fs.root)) === "profiles";
    const home = await hermesBot(fs.root, inProfiles ? path.basename(fs.root) : "Hermes");
    if (home) bots.push(home);
  }
  const profiles = pickedProfiles ? fs.root : path.join(fs.root, "profiles");
  const readsProfiles = pickedProfiles || !wanted || [...wanted].some((key) => key.startsWith("profiles/"));
  if (readsProfiles) {
    // A profile left out of the import isn't even looked at: it spends no budget and leaves no skip behind.
    const picked = (name: string) => !wanted || wanted.has(fs.rel(path.join(profiles, name)));
    for (const name of (await fs.entries(profiles, picked)).dirs) {
      if (bots.length >= IMPORT_LIMITS.bots) { fs.note(path.join(profiles, name), "limit"); continue; }
      const bot = await hermesBot(path.join(profiles, name), name);
      if (bot) bots.push(bot);
    }
  }
  return { source: "hermes", root: fs.root, bots, skipped: fs.skipsSince(fs.startMark), ...(fs.truncatedSince(fs.startMark) ? { skippedTruncated: true } : {}) };
}

export function previewWorkspace(source: WorkspaceSource, root?: string, allowedRoots?: readonly string[], options?: WorkspaceOptions) {
  const typed = root?.trim();
  // `~/…` as people type it: the gateway's home folder.
  const target = !typed ? defaultWorkspaceRoot(source) : typed === "~" || /^~[\\/]/.test(typed) ? path.join(os.homedir(), typed.slice(1)) : typed;
  return source === "openclaw" ? previewOpenClaw(target, allowedRoots, options) : previewHermes(target, allowedRoots, options);
}

/** What the gateway does with each picked Bot. Injected, so this module never knows the Bot store. */
export type WorkspaceImportTarget = {
  createBot: (input: { name: string; instructions: string; color: string | null; source: WorkspaceSource }) => Promise<{ slug: string }>;
  writeMemory: (slug: string, file: ImportedFile) => Promise<void>;
  writeSkill: (slug: string, skill: ImportedFile) => Promise<void>;
};

/**
 * What one import did, Bot by Bot: what came over with its counts, what it left out, which Bots weren't made,
 * and which failed with the message a person can act on.
 */
export type ImportedBotResult = {
  key: string;
  slug: string;
  name: string;
  instructions: boolean;
  memory: number;
  skills: number;
  skippedMemory: number;
  skippedSkills: number;
  skipped: ImportSkip[];
  skippedTruncated?: boolean;
};
export type NotImportedBotResult = {
  key: string;
  name: string;
  reason: "limit" | "link" | "empty" | "not-found";
  skipped: ImportSkip[];
  skippedTruncated?: boolean;
};
export type FailedBotResult = { key: string; name: string; slug?: string; error: string };
export type WorkspaceImportResult = {
  imported: ImportedBotResult[];
  notImported: NotImportedBotResult[];
  failed: FailedBotResult[];
  skipped: ImportSkip[];
  skippedTruncated?: boolean;
};

/**
 * Import the picked Bots. The preview is read again here (never taken from the browser), and only for those
 * keys, so the budget covers what's being imported instead of every Bot on the disk, and what lands is exactly
 * what's on disk now, under the same checks. File names are reduced to a safe base name.
 *
 * A Bot with nothing to bring is never created: it's reported as not imported, with the skips behind it. One
 * Bot that fails to save doesn't take the others down with it.
 */
export async function importWorkspace(
  input: { source: WorkspaceSource; root?: string; keys: readonly string[]; allowedRoots?: readonly string[] },
  target: WorkspaceImportTarget,
): Promise<WorkspaceImportResult> {
  // One key, one Bot: the same key may arrive twice.
  const keys = [...new Set(input.keys)];
  const preview = await previewWorkspace(input.source, input.root, input.allowedRoots, { keys });
  const drafts = new Map(preview.bots.map((bot) => [bot.key, bot]));
  const imported: ImportedBotResult[] = [];
  const notImported: NotImportedBotResult[] = [];
  const failed: FailedBotResult[] = [];
  for (const key of keys) {
    const draft = drafts.get(key);
    if (!draft || (!draft.instructions && !draft.memory.length && !draft.skills.length)) {
      const ownsSkip = (skip: ImportSkip) => key === "."
        ? (input.source === "openclaw" || (skip.path !== "profiles" && !skip.path.startsWith("profiles/")))
        : (skip.path === key || skip.path.startsWith(`${key}/`));
      const skipped = draft?.skipped ?? preview.skipped.filter(ownsSkip);
      const reason: NotImportedBotResult["reason"] = skipped.some((skip) => skip.path === key && skip.reason === "link") ? "link"
        : (draft || skipped.some((skip) => skip.reason === "limit")) ? "limit"
          : skipped.length ? "empty" : "not-found";
      notImported.push({
        key, name: draft?.name ?? (key === "." ? (input.source === "hermes" ? "Hermes" : "OpenClaw") : path.basename(key)), reason, skipped,
        ...(draft?.skippedTruncated ? { skippedTruncated: true } : {}),
      });
      continue;
    }
    let slug: string | undefined;
    try {
      slug = (await target.createBot({ name: draft.name, instructions: draft.instructions, color: draft.color, source: input.source })).slug;
      for (const file of draft.memory) await target.writeMemory(slug, { name: safeFileName(file.name, ".md"), text: file.text });
      for (const skill of draft.skills) await target.writeSkill(slug, { name: safeFileName(skill.name, ""), text: skill.text });
      imported.push({
        key, slug, name: draft.name, instructions: Boolean(draft.instructions), memory: draft.memory.length, skills: draft.skills.length,
        skippedMemory: draft.skippedMemory, skippedSkills: draft.skippedSkills, skipped: draft.skipped,
        ...(draft.skippedTruncated ? { skippedTruncated: true } : {}),
      });
    } catch (problem) {
      // What a person can act on (a name already taken, say) is said as it is; anything else is a bug here.
      const status = Number((problem as { status?: number }).status);
      const error = status >= 400 && status < 500 ? String((problem as Error).message) : slug ? "Couldn't save all files for this Bot." : "Couldn't create this Bot.";
      failed.push({ key, name: draft.name, ...(slug ? { slug } : {}), error });
    }
  }
  return { imported, notImported, failed, skipped: preview.skipped, ...(preview.skippedTruncated ? { skippedTruncated: true } : {}) };
}

/** A base name with no folders, dots in front or odd characters; `ext` is added when missing. */
export function safeFileName(name: string, ext: string): string {
  const base = path.basename(name.replace(/\\/g, "/")).replace(/^\.+/, "").replace(/[^\w.-]+/g, "-").slice(0, 80) || "imported";
  return ext && !base.toLowerCase().endsWith(ext) ? base + ext : base;
}
