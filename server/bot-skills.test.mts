import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ServerResponse } from "node:http";
import { test } from "node:test";
import type { Bot } from "./main-bot.mts";
import { SKILL_FILE_MAX_BYTES, SKILLS_MAX_CANDIDATES, SKILLS_MAX_COUNT, isStrictlyWithin, parseSkillFrontmatter, scanBotSkills } from "./bot-skills.mts";
import { createBotSkillsRoutes } from "./routes/bot-skills.mts";

/** A directory link that works without extra privileges on Windows. */
const dirLink = process.platform === "win32" ? "junction" : "dir";

async function workspace(t: { after: (fn: () => unknown) => void }) {
  const root = await mkdtemp(path.join(tmpdir(), "bot-skills-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const skill = async (root: string, folder: string, name: string, content?: string) => {
  await mkdir(path.join(root, ...folder.split("/"), name), { recursive: true });
  await writeFile(path.join(root, ...folder.split("/"), name, "SKILL.md"), content ?? `---\nname: ${name}\ndescription: Does ${name} things.\n---\n\nBody.\n`);
};

test("a scan reads the four harness folders and nothing deeper", async (t) => {
  const root = await workspace(t);
  for (const folder of [".agents/skills", ".claude/skills", ".codex/skills", ".pi/skills"]) await skill(root, folder, "review", "---\nname: Code review\ndescription: Reviews a diff.\n---\n");
  // A nested skill is not a skill the harness loads, so it must not be listed.
  await skill(root, ".claude/skills", "nested/child", "---\nname: Child\ndescription: Hidden.\n---\n");
  const scan = await scanBotSkills(root);
  assert.deepEqual(scan.skills.map(({ name, title, description, folder, path: rel }) => ({ name, title, description, folder, path: rel })), [
    { name: "review", title: "Code review", description: "Reviews a diff.", folder: ".agents/skills", path: ".agents/skills/review/SKILL.md" },
    { name: "review", title: "Code review", description: "Reviews a diff.", folder: ".claude/skills", path: ".claude/skills/review/SKILL.md" },
    { name: "review", title: "Code review", description: "Reviews a diff.", folder: ".codex/skills", path: ".codex/skills/review/SKILL.md" },
    { name: "review", title: "Code review", description: "Reviews a diff.", folder: ".pi/skills", path: ".pi/skills/review/SKILL.md" },
  ]);
  assert.equal(scan.incomplete, false);
});

test("frontmatter supplies the title and description, and the folder name stands in when it is missing", async (t) => {
  const root = await workspace(t);
  await skill(root, ".agents/skills", "quoted", '---\nname: "Folded quote"\ndescription: \'Single quoted\'\n---\n');
  await skill(root, ".agents/skills", "block", "---\nname: Block name\ndescription: |\n  First line\n  second line.\n---\n");
  await skill(root, ".agents/skills", "bare", "No frontmatter at all.\n");
  const scan = await scanBotSkills(root);
  const byName = Object.fromEntries(scan.skills.map((entry) => [entry.name, entry]));
  assert.equal(byName.quoted.title, "Folded quote");
  assert.equal(byName.quoted.description, "Single quoted");
  assert.equal(byName.block.description, "First line second line.");
  assert.equal(byName.bare.title, "bare");
  assert.equal(byName.bare.description, "");
});

test("frontmatter parsing keeps only the two fields the dialog needs", () => {
  assert.deepEqual(parseSkillFrontmatter("---\nname: One\ndescription: Two\nallowed-tools: Read\n---\nBody"), { name: "One", description: "Two" });
  assert.deepEqual(parseSkillFrontmatter("\uFEFF---\r\nname: Crlf\r\n---\r\n"), { name: "Crlf", description: null });
  assert.deepEqual(parseSkillFrontmatter("---\nname: Unterminated\n"), { name: null, description: null });
  assert.deepEqual(parseSkillFrontmatter("---\ntitle: Other\n---\n"), { name: null, description: null });
});

test("containment is decided by whole path segments, never by a shared prefix", () => {
  const root = path.join(path.sep, "bots", "alpha");
  assert.equal(isStrictlyWithin(root, path.join(root, "skills", "demo")), true);
  assert.equal(isStrictlyWithin(root, root), false, "the workspace itself is not inside itself");
  assert.equal(isStrictlyWithin(root, path.join(root, "..", "beta")), false);
  assert.equal(isStrictlyWithin(root, path.join(path.sep, "bots", "alpha2", "skills")), false, "a sibling sharing the prefix is outside");
  assert.equal(isStrictlyWithin(root, path.join(path.sep, "etc", "passwd")), false);
});

test("a link that stays inside the workspace is the skill it points at", async (t) => {
  const root = await workspace(t);
  await skill(root, ".bot/skills", "demo", "---\nname: Demo\ndescription: Lives in .bot.\n---\n");
  // A relative link is what a Bot creates with `ln -s ../../.bot/skills/demo`.
  const target = process.platform === "win32" ? path.join(root, ".bot", "skills", "demo") : path.join("..", "..", ".bot", "skills", "demo");
  await mkdir(path.join(root, ".agents", "skills"), { recursive: true });
  await symlink(target, path.join(root, ".agents", "skills", "demo"), dirLink);
  // A linked harness folder is followed too, as long as it lands inside the same workspace.
  await mkdir(path.join(root, ".claude"), { recursive: true });
  await symlink(path.join(root, ".bot", "skills"), path.join(root, ".claude", "skills"), dirLink);
  // A linked skill file needs a privilege Windows CI may not grant.
  if (process.platform !== "win32") {
    await mkdir(path.join(root, ".pi", "skills", "linked-file"), { recursive: true });
    await symlink(path.join(root, ".bot", "skills", "demo", "SKILL.md"), path.join(root, ".pi", "skills", "linked-file", "SKILL.md"));
  }
  const scan = await scanBotSkills(root);
  const found = scan.skills.map((entry) => `${entry.folder}/${entry.name}`).sort();
  assert.deepEqual(found, process.platform === "win32"
    ? [".agents/skills/demo", ".claude/skills/demo"]
    : [".agents/skills/demo", ".claude/skills/demo", ".pi/skills/linked-file"]);
  assert.equal(scan.incomplete, false, "an internal link is a skill like any other, not a warning");
  assert.equal(scan.skills[0].title, "Demo");
});

test("external, broken and looping links are skipped and flagged, and the rest of the scan still runs", async (t) => {
  const root = await workspace(t);
  const outside = await mkdtemp(path.join(tmpdir(), "bot-skills-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await skill(outside, ".agents/skills", "secret");
  await skill(root, ".agents/skills", "kept");
  await mkdir(path.join(root, ".codex", "skills"), { recursive: true });
  // 1. A skill folder pointing at a real skill elsewhere.
  await symlink(path.join(outside, ".agents", "skills", "secret"), path.join(root, ".codex", "skills", "external"), dirLink);
  // 2. A harness folder pointing out of the workspace.
  await mkdir(path.join(root, ".claude"), { recursive: true });
  await symlink(path.join(outside, ".agents", "skills"), path.join(root, ".claude", "skills"), dirLink);
  // 3. A link to nothing, and two links that only point at each other.
  await symlink(path.join(root, ".codex", "skills", "gone"), path.join(root, ".codex", "skills", "broken"), dirLink);
  await symlink(path.join(root, ".codex", "skills", "loop-b"), path.join(root, ".codex", "skills", "loop-a"), dirLink);
  await symlink(path.join(root, ".codex", "skills", "loop-a"), path.join(root, ".codex", "skills", "loop-b"), dirLink);
  // 4. The skill file itself pointing out (a file link needs a privilege Windows CI may not grant).
  if (process.platform !== "win32") {
    await mkdir(path.join(root, ".pi", "skills", "linked-file"), { recursive: true });
    await symlink(path.join(outside, ".agents", "skills", "secret", "SKILL.md"), path.join(root, ".pi", "skills", "linked-file", "SKILL.md"));
  }
  const scan = await scanBotSkills(root);
  assert.deepEqual(scan.skills.map((entry) => `${entry.folder}/${entry.name}`), [".agents/skills/kept"]);
  assert.equal(scan.incomplete, true, "a refused link is reported, never silently treated as empty");
});

test("the candidate budget covers work the skill limit never sees", async (t) => {
  const root = await workspace(t);
  const skillsDir = path.join(root, ".agents", "skills");
  for (let index = 0; index < SKILLS_MAX_CANDIDATES; index++) await mkdir(path.join(skillsDir, `n${index}`), { recursive: true });
  // Exactly the budget: every entry was looked at and none of them is a skill.
  assert.deepEqual(await scanBotSkills(root), { skills: [], incomplete: false });
  await mkdir(path.join(skillsDir, "one-more"), { recursive: true });
  assert.deepEqual(await scanBotSkills(root), { skills: [], incomplete: true }, "an entry the budget could not reach is reported, never dropped silently");
});

test("a skill file larger than 64 KB is read only up to the cap", async (t) => {
  const root = await workspace(t);
  await skill(root, ".agents/skills", "huge", `---\nname: ${"N".repeat(SKILL_FILE_MAX_BYTES)}\ndescription: ${"D".repeat(SKILL_FILE_MAX_BYTES)}\n---\n`);
  const scan = await scanBotSkills(root);
  assert.equal(scan.skills.length, 1);
  assert.equal(scan.skills[0].name, "huge");
  assert.ok(scan.skills[0].title.length <= SKILL_FILE_MAX_BYTES, "only the first 64 KB of a skill file is read");
});

test("more than 200 skills stop the scan and report it incomplete", async (t) => {
  const root = await workspace(t);
  for (let index = 0; index < SKILLS_MAX_COUNT + 5; index++) {
    const dir = path.join(root, ".agents", "skills", `s${index}`);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), `---\nname: Skill ${index}\n---\n`);
  }
  const capped = await scanBotSkills(root);
  assert.equal(capped.skills.length, SKILLS_MAX_COUNT);
  assert.equal(capped.incomplete, true);

  // A Bot with none of the four folders is a Bot with no skills there, and that is not a failure.
  assert.deepEqual(await scanBotSkills((await workspace(t))), { skills: [], incomplete: false });
  assert.deepEqual(await scanBotSkills(path.join(root, "does-not-exist")), { skills: [], incomplete: true });
  await writeFile(path.join(root, "a-file"), "");
  assert.deepEqual(await scanBotSkills(path.join(root, "a-file")), { skills: [], incomplete: true }, "a workspace that is not a folder is never reported as having no skills");
});

test("the route answers this machine's Bots and never scans another machine's folder", async (t) => {
  const root = await workspace(t);
  await skill(root, ".pi/skills", "memory");
  const bots = new Map<string, Bot>([
    ["local-bot", { slug: "local-bot", workspaceRoot: root, name: "Local", label: "", shape: "sphere", color: "teal", section: null, pinned: false, hidden: false, primary: false, creator: false, notifications: false, projectId: null, mainThreadId: null, createdAt: "2026-01-01", adopted: false, environmentId: "local", dataDir: root }],
    // An adopted Bot keeps its files in the project folder it was made from.
    ["adopted-bot", { slug: "adopted-bot", workspaceRoot: root, name: "Adopted", label: "", shape: "sphere", color: "teal", section: null, pinned: false, hidden: false, primary: false, creator: false, notifications: false, projectId: "p1", mainThreadId: null, createdAt: "2026-01-01", adopted: true, environmentId: "env-other", dataDir: path.join(root, ".bot") }],
  ]);
  const answers: { status: number; body: any; headers: Record<string, unknown> }[] = [];
  const send = (_res: ServerResponse, status: number, body: unknown, headers = {}) => { answers.push({ status, body, headers }); };
  const routes = createBotSkillsRoutes({
    // The user's own home is a disposable folder, so the answer never depends on the machine running the test.
    home: path.join(root, "home"),
    getBot: async (slug) => bots.get(slug) ?? null,
    runsHere: async (bot) => (bot.environmentId ?? "local") === "local",
    adoptedEntry: async () => null,
    send,
    readBody: async () => ({}),
    requireJson: () => {},
  });
  const call = async (p: string) => routes.handle({} as any, {} as any, new URL(`http://x${p}`));

  assert.equal(await call("/api/bots/local-bot/skills"), true);
  assert.equal(answers[0].status, 200);
  assert.deepEqual(answers[0].body, {
    available: true,
    skills: [{ name: "memory", title: "memory", description: "Does memory things.", folder: ".pi/skills", path: ".pi/skills/memory/SKILL.md" }],
    incomplete: false, canonical: [], manifestError: false, shared: [], sharedIncomplete: false,
    // A loose workspace skill is Pi's, and the switch that could turn it off is not Threebot's to offer.
    effective: {
      skills: [{ slug: "memory", title: "memory", description: "Does memory things.", origin: "bot", source: ".pi/skills", harnesses: ["pi"], enforcement: "suggested", disabled: false }],
      shadowed: [],
      incomplete: false,
      // No T3 settings access in this gateway: inherited skills stay read only.
      inherited: { available: false, reason: "t3-unsupported" },
    },
  });
  assert.equal(String(answers[0].headers["cache-control"]), "no-store");

  await call("/api/bots/adopted-bot/skills");
  assert.deepEqual(answers[1].body, { available: false, reason: "remote" });

  await call("/api/bots/missing/skills");
  assert.equal(answers[2].status, 404);

  assert.equal(await call("/api/bots/local-bot/other"), false, "other paths are left to the rest of the gateway");
});

test("shared library routes: promote, toggle, replace-symlink and delete reconcile local Bots only", async (t) => {
  const root = await workspace(t);
  const appDir = path.join(root, "app");
  const alphaRoot = path.join(root, "alpha");
  const betaRoot = path.join(root, "beta");
  const remoteRoot = path.join(root, "remote");
  await mkdir(appDir, { recursive: true });
  for (const dir of [alphaRoot, betaRoot, remoteRoot]) await mkdir(dir, { recursive: true });
  const put = async (base: string, rel: string, text: string) => {
    await mkdir(path.join(base, ...rel.split("/").slice(0, -1)), { recursive: true });
    await writeFile(path.join(base, ...rel.split("/")), text);
  };
  const botFor = (slug: string, workspaceRoot: string, environmentId = "local"): Bot => ({
    slug, workspaceRoot, name: slug === "alpha" ? "Alpha" : slug === "beta" ? "Beta" : "Remote", label: "", shape: "sphere", color: "teal",
    section: null, pinned: false, hidden: false, primary: false, creator: false, notifications: false, projectId: null, mainThreadId: null,
    createdAt: "2026-01-01", adopted: false, environmentId, dataDir: workspaceRoot,
  });
  const bots = new Map<string, Bot>([
    ["alpha", botFor("alpha", alphaRoot)],
    ["beta", botFor("beta", betaRoot)],
    ["remote", botFor("remote", remoteRoot, "env-elsewhere")],
  ]);
  await put(alphaRoot, ".bot/skills/review/SKILL.md", "---\nname: Review\ndescription: Reviews.\n---\n");
  await put(alphaRoot, ".bot/skills/extra/SKILL.md", "---\nname: Extra\ndescription: Stays.\n---\n");
  await put(betaRoot, ".bot/skills/notes/SKILL.md", "---\nname: Notes\n---\n");

  const answers: { status: number; body: any }[] = [];
  let body: unknown = {};
  let syncs = 0;
  const routes = createBotSkillsRoutes({
    // The user's own home is a disposable folder, so the answer never depends on the machine running the test.
    home: path.join(root, "home"),
    getBot: async (slug) => bots.get(slug) ?? null,
    runsHere: async (bot) => (bot.environmentId ?? "local") === "local",
    adoptedEntry: async () => null,
    appDir,
    listBots: async () => [...bots.values()],
    saveBot: async (slug, patch) => { const bot = bots.get(slug)!; Object.assign(bot, patch); return bot; },
    onSync: () => { syncs++; },
    send: (_res, status, responseBody) => { answers.push({ status, body: responseBody }); },
    readBody: async () => body,
    requireJson: () => {},
  });
  const call = async (method: string, p: string, payload?: unknown) => {
    body = payload ?? {};
    answers.length = 0;
    const req = { method } as any;
    try {
      const handled = await routes.handle(req, {} as any, new URL(`http://x${p}`));
      return { handled, status: answers[0]?.status, response: answers[0]?.body };
    } catch (error) {
      // The gateway turns a thrown {status} into its answer; mirror that here.
      return { handled: true, status: (error as { status?: number }).status ?? 500, response: { error: (error as Error).message } };
    }
  };

  // Promote Alpha's review and extra into the library; a second promote is a conflict.
  let r = await call("POST", "/api/bots/alpha/skills/promote", { slug: "review" });
  assert.equal(r.status, 200);
  assert.equal(r.response.promoted, "review");
  r = await call("POST", "/api/bots/alpha/skills/promote", { slug: "extra" });
  assert.equal(r.status, 200);
  r = await call("POST", "/api/bots/alpha/skills/promote", { slug: "review" });
  assert.equal(r.status, 409);

  // Enabling a skill not in the library is refused.
  r = await call("POST", "/api/bots/beta/skills/shared", { slug: "ghost", enabled: true });
  assert.equal(r.status, 404);

  // Beta turns both on: both are projected, and Alpha's list names Beta as a user.
  r = await call("POST", "/api/bots/beta/skills/shared", { slug: "review", enabled: true });
  assert.equal(r.status, 200);
  r = await call("POST", "/api/bots/beta/skills/shared", { slug: "extra", enabled: true });
  assert.equal(r.status, 200);
  assert.deepEqual(bots.get("beta")!.sharedSkills, ["review", "extra"]);
  assert.equal(await import("node:fs/promises").then((fs) => fs.readFile(path.join(betaRoot, ".agents/skills/review/SKILL.md"), "utf8")), "---\nname: Review\ndescription: Reviews.\n---\n");
  r = await call("GET", "/api/bots/alpha/skills");
  const alphaShared = r.response.shared.find((entry: any) => entry.slug === "review");
  assert.deepEqual(alphaShared.usedBy, [{ slug: "beta", name: "Beta" }], "other Bots are named, not Alpha itself");
  assert.equal(alphaShared.availability, "available");

  // The library endpoint lists skills, Bots and usage.
  r = await call("GET", "/api/skills/shared");
  const reviewEntry = r.response.skills.find((entry: any) => entry.slug === "review");
  assert.ok(reviewEntry);
  assert.deepEqual(reviewEntry.usedBy, [{ slug: "beta", name: "Beta" }]);
  assert.equal(r.response.bots.find((entry: any) => entry.slug === "beta").sharedSkills.includes("review"), true);

  // Remote Bots refuse writes with a 409 naming their host machine.
  r = await call("POST", "/api/bots/remote/skills/shared", { slug: "review", enabled: true });
  assert.equal(r.status, 409);

  // Replace a blocking symlink on Beta with the managed copy; the target is untouched.
  const outside = path.join(root, "outside");
  await put(outside, "sentinel.txt", "Keep me.\n");
  await rm(path.join(betaRoot, ".agents/skills/review"), { recursive: true, force: true });
  try { await symlink(outside, path.join(betaRoot, ".agents/skills/review"), dirLink); }
  catch { return t.skip("links need extra privileges here"); }
  r = await call("POST", "/api/bots/beta/skills/replace-symlink", { root: ".agents/skills", slug: "review" });
  assert.equal(r.status, 200, JSON.stringify(r.response));
  assert.equal(r.response.shared.find((entry: any) => entry.slug === "review").targets[0].status, "synced");
  assert.equal(await import("node:fs/promises").then((fs) => fs.readFile(path.join(outside, "sentinel.txt"), "utf8")), "Keep me.\n");

  // Deleting from the library reconciles local Bots and preserves Beta's setting as missing.
  const before = syncs;
  r = await call("DELETE", "/api/skills/shared/review");
  assert.equal(r.status, 200);
  assert.equal(r.response.removed, true);
  assert.ok(Array.isArray(r.response.cleanup) && r.response.cleanup.some((entry: any) => entry.slug === "beta"), "local Bots were reconciled");
  assert.equal(r.response.cleanup.some((entry: any) => entry.slug === "remote"), false, "remote Bots are never mutated");
  assert.equal(syncs > before, true, "peers are told to sync");
  assert.deepEqual(bots.get("beta")!.sharedSkills, ["review", "extra"], "the setting survives as missing");
  assert.equal(r.response.library.skills.some((skill: any) => skill.slug === "review"), false);
  // Deleting `review` must NOT drop `extra`'s projections on Beta!
  assert.equal(await import("node:fs/promises").then((fs) => fs.readFile(path.join(betaRoot, ".agents/skills/extra/SKILL.md"), "utf8")), "---\nname: Extra\ndescription: Stays.\n---\n");
  assert.equal(await import("node:fs/promises").then((fs) => fs.lstat(path.join(betaRoot, ".agents/skills/review/SKILL.md")).then(() => true, () => false)), false, "deleted shared skill copy was removed");
  r = await call("GET", "/api/bots/beta/skills");
  assert.equal(r.response.shared.find((entry: any) => entry.slug === "review").availability, "missing");
  assert.equal(r.response.shared.find((entry: any) => entry.slug === "extra").targets[0].status, "synced");
  assert.equal(r.response.canonical.some((entry: any) => entry.slug === "review"), false, "nothing was promoted into Beta's own folder");
  // Disabling a missing shared skill is always allowed so Bots can clear stale entries.
  r = await call("POST", "/api/bots/beta/skills/shared", { slug: "review", enabled: false });
  assert.equal(r.status, 200);
  assert.deepEqual(bots.get("beta")!.sharedSkills, ["extra"]);
});
