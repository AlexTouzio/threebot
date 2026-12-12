// One Bot's skills as its own workspace holds them, plus the canonical copy of them and their copies in the
// harness folders. Reading is free and writes nothing; syncing and sharing are explicit actions.
import type { IncomingMessage } from "node:http";
import type { Bot } from "../main-bot.mts";
import { sanitizeDisabledSkills, sanitizeSharedSkills } from "../main-bot.mts";
import { scanBotSkills } from "../bot-skills.mts";
import { resolveEffectiveSkills } from "../bot-skills-effective.mts";
import {
  adoptSkillToCanonical,
  deleteSharedSkill,
  inspectBotSkillsSync,
  isSkillSlug,
  promoteBotSkillToShared,
  readSharedLibrary,
  replaceSkillSymlink,
  sharedSkillsLock,
  syncBotSkills,
  type BotSkillsSyncState,
  type SharedLibrarySkill,
} from "../bot-skills-sync.mts";
import { withFileLock } from "../file-lock.mts";
import type { AdoptedBot } from "../adopted-bots.mts";
import { createRouter, type SendFn } from "./router.mts";

const SLUG = /^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/skills$/;
const SYNC = /^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/skills\/sync$/;
const ADOPT = /^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/skills\/adopt$/;
const REPLACE = /^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/skills\/replace-symlink$/;
const SHARED = /^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/skills\/shared$/;
const PROMOTE = /^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/skills\/promote$/;
const POLICY = /^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/skills\/policy$/;
const LIBRARY = /^\/api\/skills\/shared$/;
const LIBRARY_SLUG = /^\/api\/skills\/shared\/([a-z0-9][a-z0-9-]{0,62})$/;

const bad = (message: string) => Object.assign(new Error(message), { status: 400 });

export function createBotSkillsRoutes({ getBot, runsHere, adoptedEntry, send, readBody, requireJson, appDir, listBots, saveBot, onSync, home }: {
  getBot: (slug: string) => Promise<Bot | null>;
  /** Whether this gateway can read that Bot's folder: it is the machine that hosts it. */
  runsHere: (bot: Bot) => Promise<boolean>;
  /** The adoption record of a Bot made from a project, which is also what its git repo is read from. */
  adoptedEntry: (slug: string) => Promise<AdoptedBot | null>;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
  /** `.botapp`, whose `skills/` folder is the shared library. Absent keeps the pre-library routes working. */
  appDir?: string | null;
  /** The user's home, where the harnesses keep their own skill folders; tests point this at a disposable one. */
  home?: string;
  listBots?: () => Promise<Bot[]>;
  saveBot?: (slug: string, patch: { [key: string]: unknown }) => Promise<Bot>;
  onSync?: () => void;
}) {
  const router = createRouter();
  const sharedToggleQueues = new Map<string, Promise<unknown>>();
  const serializeSharedToggle = <T,>(botSlug: string, work: () => Promise<T>): Promise<T> => {
    const previous = sharedToggleQueues.get(botSlug) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    const tail = next.then(() => {}, () => {});
    sharedToggleQueues.set(botSlug, tail);
    void tail.finally(() => { if (sharedToggleQueues.get(botSlug) === tail) sharedToggleQueues.delete(botSlug); });
    return next;
  };

  const sharedSlugsOf = (bot: Bot) => sanitizeSharedSkills(bot.sharedSkills);
  const disabledSlugsOf = (bot: Bot) => sanitizeDisabledSkills(bot.disabledSkills);

  /** Every skill a new session loads for this Bot, and where it came from. Reads only. */
  const effectiveFor = async (bot: Bot, state: BotSkillsSyncState) => resolveEffectiveSkills({
    workspaceRoot: bot.workspaceRoot,
    home,
    adopted: Boolean(await adoptedEntry(bot.slug)),
    shared: state.shared.filter((entry) => entry.enabled && entry.availability === "available" && !entry.overriddenByBot)
      .map(({ slug, title, description }) => ({ slug, title, description })),
    disabled: disabledSlugsOf(bot),
  });

  const usedByFor = (slug: string, bots: Bot[], exceptSlug?: string) => bots
    .filter((bot) => bot.slug !== exceptSlug && sanitizeSharedSkills(bot.sharedSkills).includes(slug))
    .map((bot) => ({ slug: bot.slug, name: bot.name }));

  /** The shared entries for one Bot, each naming the other Bots that use the same skill. */
  const enrichShared = async (bot: Bot, state: BotSkillsSyncState) => {
    const bots = listBots ? await listBots().catch(() => []) : [];
    return state.shared.map((entry) => ({ ...entry, usedBy: usedByFor(entry.slug, bots, bot.slug) }));
  };

  /** The whole library plus every Bot's use of it, for Settings › Skills. */
  const buildLibrary = async () => {
    const bots = listBots ? await listBots().catch(() => []) : [];
    if (!appDir) return { skills: [] as SharedLibrarySkill[], bots: bots.map((bot) => ({ slug: bot.slug, name: bot.name, sharedSkills: sharedSlugsOf(bot) })), incomplete: false };
    const read = await withFileLock(sharedSkillsLock(appDir), () => readSharedLibrary(appDir));
    const skills: SharedLibrarySkill[] = read.skills.map((skill) => {
      const usedBy = usedByFor(skill.slug, bots);
      return { slug: skill.slug, title: skill.title, description: skill.description, usedBy, usageCount: usedBy.length };
    });
    return {
      skills,
      bots: bots.map((bot) => ({ slug: bot.slug, name: bot.name, sharedSkills: sharedSlugsOf(bot) })),
      incomplete: read.incomplete,
    };
  };

  /** The workspace skills plus the canonical and shared state, or why this machine can't read them. */
  const readState = async (bot: Bot) => {
    const adopted = await adoptedEntry(bot.slug);
    const [scan, canonical] = await Promise.all([
      scanBotSkills(bot.workspaceRoot),
      inspectBotSkillsSync({ workspaceRoot: bot.workspaceRoot, adopted, appDir, sharedSlugs: sharedSlugsOf(bot), disabledSlugs: disabledSlugsOf(bot) }),
    ]);
    return {
      skills: scan.skills,
      incomplete: scan.incomplete || canonical.incomplete,
      canonical: canonical.canonical,
      manifestError: canonical.manifestError,
      shared: await enrichShared(bot, canonical),
      sharedIncomplete: canonical.sharedIncomplete,
      effective: await effectiveFor(bot, canonical),
    };
  };

  /** The answer both write routes share: what the Bot's folder holds now, after the change. */
  const stateAfter = async (bot: Bot, state: BotSkillsSyncState) => {
    const scanned = await scanBotSkills(bot.workspaceRoot);
    return {
      available: true,
      skills: scanned.skills,
      incomplete: scanned.incomplete || state.incomplete,
      canonical: state.canonical,
      manifestError: state.manifestError,
      shared: await enrichShared(bot, state),
      sharedIncomplete: state.sharedIncomplete,
      effective: await effectiveFor(bot, state),
    };
  };

  router.get(SLUG, async ({ res, match }) => {
    const bot = await getBot(match![1]);
    if (!bot) return send(res, 404, { error: "Bot not found" });
    // Another machine's Bot keeps its files there; a scan from here would describe this disk instead.
    if (!(await runsHere(bot))) return send(res, 200, { available: false, reason: "remote" }, { "cache-control": "no-store" });
    const state = await readState(bot);
    return send(res, 200, { available: true, ...state }, { "cache-control": "no-store" });
  });

  router.post(SYNC, async ({ res, match }) => {
    const bot = await getBot(match![1]);
    if (!bot) return send(res, 404, { error: "Bot not found" });
    // The copies belong to the disk the Bot lives on: another machine's Bot is not this machine's to write.
    if (!(await runsHere(bot))) return send(res, 409, { error: "Sync this Bot's skills on the machine that hosts it." });
    const adopted = await adoptedEntry(bot.slug);
    const result = await syncBotSkills({ workspaceRoot: bot.workspaceRoot, adopted, appDir, sharedSlugs: sharedSlugsOf(bot), disabledSlugs: disabledSlugsOf(bot) });
    return send(res, 200, { ...(await stateAfter(bot, result)), summary: result.summary }, { "cache-control": "no-store" });
  });

  router.post(ADOPT, async ({ req, res, match }) => {
    requireJson(req);
    const bot = await getBot(match![1]);
    if (!bot) return send(res, 404, { error: "Bot not found" });
    if (!(await runsHere(bot))) return send(res, 409, { error: "Share this Bot's skills on the machine that hosts it." });
    const body = await readBody(req);
    const sourceFolder = typeof body?.sourceFolder === "string" ? body.sourceFolder : "";
    const slug = typeof body?.slug === "string" ? body.slug : "";
    const adopted = await adoptedEntry(bot.slug);
    const result = await adoptSkillToCanonical({ workspaceRoot: bot.workspaceRoot, sourceFolder, slug, adopted, appDir, sharedSlugs: sharedSlugsOf(bot), disabledSlugs: disabledSlugsOf(bot) });
    onSync?.();
    return send(res, 200, { ...(await stateAfter(bot, result)), adopted: result.adopted }, { "cache-control": "no-store" });
  });

  router.post(REPLACE, async ({ req, res, match }) => {
    requireJson(req);
    const bot = await getBot(match![1]);
    if (!bot) return send(res, 404, { error: "Bot not found" });
    if (!(await runsHere(bot))) return send(res, 409, { error: "Replace this Bot's skill link on the machine that hosts it." });
    const body = await readBody(req);
    const root = typeof body?.root === "string" ? body.root : "";
    const slug = typeof body?.slug === "string" ? body.slug : "";
    const adopted = await adoptedEntry(bot.slug);
    const result = await replaceSkillSymlink({ workspaceRoot: bot.workspaceRoot, appDir, root, slug, sharedSlugs: sharedSlugsOf(bot), disabledSlugs: disabledSlugsOf(bot), adopted });
    onSync?.();
    return send(res, 200, { ...(await stateAfter(bot, result)), summary: result.summary }, { "cache-control": "no-store" });
  });

  router.post(SHARED, async ({ req, res, match }) => {
    requireJson(req);
    const botSlug = match![1];
    if (!appDir || !saveBot) throw bad("The shared skill library is not available on this machine.");
    const body = await readBody(req);
    const slug = typeof body?.slug === "string" ? body.slug : "";
    if (!isSkillSlug(slug)) throw bad("Choose a skill name of lowercase letters, numbers and dashes.");
    if (typeof body?.enabled !== "boolean") throw bad("Tell Threebot whether this Bot uses the skill.");
    return serializeSharedToggle(botSlug, async () => {
      const bot = await getBot(botSlug);
      if (!bot) return send(res, 404, { error: "Bot not found" });
      if (!(await runsHere(bot))) return send(res, 409, { error: "Use shared skills on the machine that hosts this Bot." });
      if (body.enabled) {
        const read = await withFileLock(sharedSkillsLock(appDir), () => readSharedLibrary(appDir));
        if (!read.present.has(slug)) return send(res, 404, { error: `The shared library has no skill named ${slug}.` });
        if (read.problems.has(slug)) return send(res, 409, { error: `The shared skill ${slug} couldn't be read safely.` });
      }
      const current = sharedSlugsOf(bot);
      const next = body.enabled ? [...new Set([...current, slug])] : current.filter((entry) => entry !== slug);
      // The Bot registry lock is taken and released before the shared/skills locks below (lock DAG order).
      const saved = await saveBot(bot.slug, { sharedSkills: next });
      const adopted = await adoptedEntry(bot.slug);
      const result = await syncBotSkills({ workspaceRoot: saved.workspaceRoot, adopted, appDir, sharedSlugs: sharedSlugsOf(saved), disabledSlugs: disabledSlugsOf(saved) });
      onSync?.();
      return send(res, 200, { ...(await stateAfter(saved, result)), summary: result.summary }, { "cache-control": "no-store" });
    });
  });

  router.post(PROMOTE, async ({ req, res, match }) => {
    requireJson(req);
    const bot = await getBot(match![1]);
    if (!bot) return send(res, 404, { error: "Bot not found" });
    if (!(await runsHere(bot))) return send(res, 409, { error: "Add this Bot's skill to the shared library on the machine that hosts it." });
    if (!appDir) throw bad("The shared skill library is not available on this machine.");
    const body = await readBody(req);
    const slug = typeof body?.slug === "string" ? body.slug : "";
    if (!isSkillSlug(slug)) throw bad("Choose a skill name of lowercase letters, numbers and dashes.");
    await promoteBotSkillToShared({ workspaceRoot: bot.workspaceRoot, appDir, slug });
    onSync?.();
    const adopted = await adoptedEntry(bot.slug);
    const result = await inspectBotSkillsSync({ workspaceRoot: bot.workspaceRoot, adopted, appDir, sharedSlugs: sharedSlugsOf(bot), disabledSlugs: disabledSlugsOf(bot) });
    return send(res, 200, { ...(await stateAfter(bot, result)), promoted: slug }, { "cache-control": "no-store" });
  });

  /** Turn one of the Bot's own skills off (or back on) for this Bot only: the copies leave its folders. */
  router.post(POLICY, async ({ req, res, match }) => {
    requireJson(req);
    const botSlug = match![1];
    if (!saveBot) throw bad("Skill controls are not available on this machine.");
    const body = await readBody(req);
    const slug = typeof body?.slug === "string" ? body.slug : "";
    if (!isSkillSlug(slug)) throw bad("Choose a skill name of lowercase letters, numbers and dashes.");
    if (typeof body?.disabled !== "boolean") throw bad("Tell Threebot whether this Bot loads the skill.");
    return serializeSharedToggle(botSlug, async () => {
      const bot = await getBot(botSlug);
      if (!bot) return send(res, 404, { error: "Bot not found" });
      if (!(await runsHere(bot))) return send(res, 409, { error: "Change this Bot's skills on the machine that hosts it." });
      const current = disabledSlugsOf(bot);
      const next = body.disabled ? [...new Set([...current, slug])] : current.filter((entry) => entry !== slug);
      const saved = await saveBot(bot.slug, { disabledSkills: next });
      const adopted = await adoptedEntry(bot.slug);
      const result = await syncBotSkills({ workspaceRoot: saved.workspaceRoot, adopted, appDir, sharedSlugs: sharedSlugsOf(saved), disabledSlugs: disabledSlugsOf(saved) });
      onSync?.();
      return send(res, 200, { ...(await stateAfter(saved, result)), summary: result.summary }, { "cache-control": "no-store" });
    });
  });

  router.get(LIBRARY, async ({ res }) => {
    const library = await buildLibrary();
    return send(res, 200, library, { "cache-control": "no-store" });
  });

  router.delete(LIBRARY_SLUG, async ({ res, match }) => {
    const slug = match![1];
    if (!appDir) throw bad("The shared skill library is not available on this machine.");
    if (!isSkillSlug(slug)) throw bad("Choose a skill name of lowercase letters, numbers and dashes.");
    // Snapshot the Bots (and which live here) before any skills lock: the registry lock is never taken inside one.
    const bots = (listBots ? await listBots().catch(() => []) : []).sort((a, b) => a.slug.localeCompare(b.slug));
    const local: Bot[] = [];
    for (const bot of bots) if (await runsHere(bot)) local.push(bot);
    const adoptedBySlug = new Map<string, AdoptedBot | null>();
    for (const bot of local) adoptedBySlug.set(bot.slug, await adoptedEntry(bot.slug));
    const result = await deleteSharedSkill({
      appDir,
      slug,
      reconcile: async (syncBot) => {
        const cleanup: { slug: string; summary: BotSkillsSyncState & { summary?: unknown } | unknown }[] = [];
        for (const bot of local) {
          const synced = await syncBot({ workspaceRoot: bot.workspaceRoot, adopted: adoptedBySlug.get(bot.slug) ?? null, sharedSlugs: sharedSlugsOf(bot), disabledSlugs: disabledSlugsOf(bot) });
          cleanup.push({ slug: bot.slug, summary: synced.summary });
        }
        return cleanup;
      },
    });
    onSync?.();
    const library = await buildLibrary();
    return send(res, 200, { removed: result.removed, cleanup: result.cleanup ?? [], library }, { "cache-control": "no-store" });
  });

  return router;
}
