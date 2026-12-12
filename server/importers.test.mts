import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  IMPORT_LIMITS, defaultWorkspaceRoot, importWorkspace, isSecretFileName, nameFromIdentity, planAgentMcpImports, planToServerInput, previewHermes,
  previewOpenClaw, previewWorkspace, safeFileName, suggestMcpServerName, type ImportedFile, type WorkspaceImportTarget,
} from "./importers.mts";
import { createImportRoutes } from "./routes/importers.mts";
import { readAgentMcpServer, type AgentMcpServerImport } from "./t3-extended-rpc.mts";

async function folder(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "threebot-import-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
async function put(file: string, text: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}
/** A directory link: a junction on Windows (no admin needed), a symlink elsewhere. */
const linkDir = (target: string, at: string) => symlink(target, at, process.platform === "win32" ? "junction" : "dir");
/** A file link, or false where this machine can't make one (Windows without Developer Mode). */
async function linkFile(target: string, at: string): Promise<boolean> {
  try { await symlink(target, at, "file"); return true; } catch { return false; }
}

test("suggestMcpServerName makes T3-valid names and dedupes against existing servers and reserved names", () => {
  assert.equal(suggestMcpServerName("GitHub MCP", []), "github-mcp");
  assert.equal(suggestMcpServerName("github-mcp", ["github-mcp", "github-mcp-2"]), "github-mcp-3");
  assert.equal(suggestMcpServerName("123 Ünïcode!!", []), "unicode");
  assert.equal(suggestMcpServerName("!!!", []), "mcp");
  assert.equal(suggestMcpServerName("t3-code", []), "t3-code-2", "reserved for T3 Code");
  const long = "a".repeat(60);
  assert.equal(suggestMcpServerName(long, [long.slice(0, 48)]).length, 48);
  assert.ok(suggestMcpServerName(long, [long.slice(0, 48)]).endsWith("-2"));
});

test("agent MCP servers become import plans with values to enter, ${ENV} notes and an SSE warning", () => {
  const raw: unknown[] = [
    { agent: "claude", name: "github", transport: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" } } },
    { agent: "cursor", name: "github", transport: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] } },
    { agent: "codex", name: "Linear", transport: { type: "sse", url: "https://mcp.linear.app/sse" }, valuesToEnter: ["Authorization"] },
    { agent: "grok", name: "bad", transport: { type: "http", url: "javascript:alert(1)" } },
    { agent: "opencode", name: "docs", url: "https://docs.example.test/mcp" },
  ];
  const found = raw.flatMap((entry) => readAgentMcpServer(entry) ?? []) as AgentMcpServerImport[];
  assert.equal(found.length, 4, "an unsafe address is dropped");
  const plans = planAgentMcpImports(found, ["docs"]);
  assert.deepEqual(plans.map((plan) => [plan.agent, plan.name]), [["claude", "github"], ["codex", "linear"], ["opencode", "docs-2"]], "the same server in two agents is offered once");
  assert.deepEqual(plans[0].envReferences, ["GITHUB_TOKEN"]);
  assert.match(plans[0].warnings.join(), /\$\{GITHUB_TOKEN\}/);
  assert.equal(plans[1].transport, "http");
  assert.match(plans[1].warnings.join(), /deprecated SSE/);
  assert.throws(() => planToServerInput(plans[1], {}), /Enter Authorization/);
  assert.deepEqual(planToServerInput(plans[1], { Authorization: " Bearer abc " }), { enabled: true, url: "https://mcp.linear.app/sse", headers: { Authorization: { secret: "Bearer abc" } } });
  assert.deepEqual(planToServerInput(plans[0]), { enabled: true, command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: {} });
});

test("OpenClaw: SOUL.md becomes instructions, MEMORY.md and memory/ come along, skills are found", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".openclaw", "workspace");
  await put(path.join(root, "SOUL.md"), "# Soul\nBe kind and brief.\r\n");
  await put(path.join(root, "IDENTITY.md"), "- **Name:** Clawdia\n- Emoji: 🦀\n");
  await put(path.join(root, "USER.md"), "Prefers metric units.");
  await put(path.join(root, "MEMORY.md"), "Long-term notes.");
  await put(path.join(root, "memory", "2026-12-01.md"), "Daily note.");
  await put(path.join(root, "memory", "photo.png"), "not text");
  await put(path.join(root, "skills", "weather", "SKILL.md"), "---\nname: weather\n---\nCheck the forecast.");
  await put(path.join(root, ".secret", "x.md"), "hidden");
  const preview = await previewOpenClaw(root, [home]);
  assert.equal(preview.bots.length, 1);
  const [bot] = preview.bots;
  assert.equal(bot.name, "Clawdia");
  assert.match(bot.instructions, /^# Soul\nBe kind and brief\.\n\n## About the user\n\nPrefers metric units\.$/);
  assert.deepEqual(bot.memory.map((file: ImportedFile) => file.name), ["MEMORY.md", "2026-12-01.md"]);
  assert.deepEqual(bot.skills.map((file: ImportedFile) => file.name), ["weather"]);
  assert.deepEqual(preview.skipped, [{ path: "memory/photo.png", reason: "unsupported" }]);
});

test("workspace importers reject symlink traversal: linked folders and files are skipped, never followed", async (t) => {
  const home = await folder(t);
  const outside = await folder(t);
  await put(path.join(outside, "secrets", "MEMORY.md"), "PRIVATE KEY MATERIAL");
  await put(path.join(outside, "id_rsa.md"), "PRIVATE KEY MATERIAL");
  const root = path.join(home, "claw");
  await put(path.join(root, "SOUL.md"), "Hello.");
  await mkdir(path.join(root, "skills"), { recursive: true });
  await linkDir(path.join(outside, "secrets"), path.join(root, "memory"));
  await linkDir(path.join(outside, "secrets"), path.join(root, "skills", "escape"));
  const fileLinked = await linkFile(path.join(outside, "id_rsa.md"), path.join(root, "MEMORY.md"));
  const preview = await previewOpenClaw(root, [home]);
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE KEY MATERIAL/);
  const reasons = Object.fromEntries(preview.skipped.map((skip) => [skip.path, skip.reason]));
  assert.equal(reasons.memory, "link");
  assert.equal(reasons["skills/escape"], "link");
  if (fileLinked) assert.equal(reasons["MEMORY.md"], "link");
  assert.deepEqual(preview.bots[0].memory, []);

  // A root reached through a link is read at its real place, and must still be under an allowed folder.
  await assert.rejects(previewOpenClaw(outside, [home]), /home folder/);
  const linkedRoot = path.join(home, "via-link");
  await linkDir(outside, linkedRoot);
  await assert.rejects(previewOpenClaw(linkedRoot, [home]), /home folder/, "a link inside home pointing out is refused");
  await assert.rejects(previewOpenClaw("relative/path", [home]), /full path/);
  await assert.rejects(previewOpenClaw(path.join(home, "missing"), [home]), /doesn't exist/);
});

const SECRET = "sk-ant-NEVER-IMPORT-ME";

/** A Hermes home as current Hermes writes it, with older-layout leftovers, secrets and two profiles. */
async function hermesHome(home: string) {
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "You are Hermes. Be direct.\r\n");
  await put(path.join(root, "PERSONA.md"), "Dry humour.");
  // Current Hermes keeps memory in memories/; older versions left MEMORY.md / USER.md at the root.
  await put(path.join(root, "memories", "MEMORY.md"), "Deploys go out on Tuesdays.\n§\nThe NAS is truenas.");
  await put(path.join(root, "memories", "USER.md"), "Prefers metric units.");
  await put(path.join(root, "memories", "MEMORY.md.lock"), "");
  await put(path.join(root, "MEMORY.md"), "Deploys go out on Tuesdays.\n§\nThe NAS is truenas.\n");
  await put(path.join(root, "USER.md"), "Old preferences: imperial units.");
  await put(path.join(root, "memory", "2026-12-01.md"), "Daily note.");
  await put(path.join(root, "memory", "USER.md"), "Old preferences: imperial units.");
  // Skills: category folders (what Hermes ships), a direct skill, a loose file and a name used in two categories.
  await put(path.join(root, "skills", "devops", "DESCRIPTION.md"), "DevOps skills.");
  await put(path.join(root, "skills", "devops", "sdlc-review", "SKILL.md"), "---\nname: sdlc-review\n---\nReview the SDLC.");
  await put(path.join(root, "skills", "devops", "notes", "SKILL.md"), "---\nname: notes\n---\nDevOps notes.");
  await put(path.join(root, "skills", "research", "notes", "SKILL.md"), "---\nname: notes\n---\nResearch notes.");
  await put(path.join(root, "skills", "weather", "SKILL.md"), "---\nname: weather\n---\nForecast.");
  await put(path.join(root, "skills", "quick.md"), "Quick skill.");
  // Never read, wherever they sit.
  await put(path.join(root, ".env"), `ANTHROPIC_API_KEY=${SECRET}`);
  await put(path.join(root, "auth.json"), JSON.stringify({ token: SECRET }));
  await put(path.join(root, "config.yaml"), `mcp_servers:\n  github:\n    env:\n      GITHUB_TOKEN: ${SECRET}\n`);
  await put(path.join(root, "state.db"), SECRET);
  await put(path.join(root, "cron", "jobs.json"), JSON.stringify({ jobs: [{ prompt: SECRET }] }));
  await put(path.join(root, "memories", "credentials.md"), SECRET);
  await put(path.join(root, "memory", "deploy.key"), SECRET);
  await put(path.join(root, "memory", "sessions.sqlite3"), SECRET);
  // Profiles: each its own agent with the same layout.
  await put(path.join(root, "profiles", "coder", "SOUL.md"), "You write code.");
  await put(path.join(root, "profiles", "coder", "memories", "MEMORY.md"), "Uses pnpm.");
  await put(path.join(root, "profiles", "coder", "skills", "software-development", "tdd", "SKILL.md"), "---\nname: tdd\n---\nTests first.");
  await put(path.join(root, "profiles", "coder", ".env"), `OPENAI_API_KEY=${SECRET}`);
  await put(path.join(root, "profiles", "coder", "auth.json"), SECRET);
  await put(path.join(root, "profiles", "writer", "IDENTITY.md"), "Name: Quill");
  await put(path.join(root, "profiles", "writer", "USER.md"), "Likes short sentences.");
  await put(path.join(root, "profiles", "empty", "config.yaml"), "model: x");
  return root;
}

test("Hermes: the home and every profile become Bots with SOUL.md, deduplicated memory and nested skills; secrets are never read", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  assert.equal(defaultWorkspaceRoot("hermes", home), root);
  const preview = await previewHermes(root, [home]);
  assert.equal(preview.source, "hermes");
  assert.doesNotMatch(JSON.stringify(preview), /NEVER-IMPORT-ME/, "no secret reaches the preview");
  assert.deepEqual(preview.bots.map((bot) => [bot.key, bot.name]), [[".", "Hermes"], ["profiles/coder", "coder"], ["profiles/writer", "Quill"]], "an empty profile is left out");

  const [main, coder, writer] = preview.bots;
  assert.equal(main.instructions, "You are Hermes. Be direct.\n\n## Persona\n\nDry humour.");
  // memories/ wins; the identical root MEMORY.md is not imported twice; the different root USER.md is kept beside it.
  assert.deepEqual(main.memory.map((file) => file.name), ["MEMORY.md", "USER.md", "USER-root.md", "2026-12-01.md"]);
  assert.equal(main.memory.find((file) => file.name === "USER.md")?.text, "Prefers metric units.");
  assert.deepEqual(main.skills.map((file) => file.name).sort(), ["notes", "quick", "research-notes", "sdlc-review", "weather"]);
  assert.match(main.skills.find((file) => file.name === "research-notes")?.text ?? "", /Research notes/);
  assert.deepEqual(coder.memory.map((file) => file.name), ["MEMORY.md"]);
  assert.deepEqual(coder.skills.map((file) => file.name), ["tdd"]);
  assert.equal(coder.instructions, "You write code.");
  assert.deepEqual(writer.memory, [{ name: "USER.md", text: "Likes short sentences." }]);
  assert.match(writer.instructions, /## Identity\n\nName: Quill/);

  const reasons = Object.fromEntries(preview.skipped.map((skip) => [skip.path, skip.reason]));
  assert.equal(reasons["memories/credentials.md"], "secret");
  assert.equal(reasons["memory/deploy.key"], "secret");
  assert.equal(reasons["memory/sessions.sqlite3"], "secret");
  assert.ok(!preview.skipped.some((skip) => /(^|\/)\.env$|auth\.json|config\.yaml|state\.db|jobs\.json/.test(skip.path)), "files the importer never looks for are not even listed");
});

test("Hermes: one profile folder, or the profiles folder, can be picked directly", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  const one = await previewHermes(path.join(root, "profiles", "coder"), [home]);
  assert.deepEqual(one.bots.map((bot) => [bot.key, bot.name]), [[".", "coder"]]);
  const all = await previewHermes(path.join(root, "profiles"), [home]);
  assert.deepEqual(all.bots.map((bot) => [bot.key, bot.name]), [["coder", "coder"], ["writer", "Quill"]]);
  // `~/…` as typed in the dialog resolves to the gateway's home folder; nothing outside allowed roots is read.
  await assert.rejects(previewWorkspace("hermes", root, [path.join(home, "elsewhere")]), /home folder/);
});

test("Hermes: linked profiles, skill categories and memory files are skipped, never followed", async (t) => {
  const home = await folder(t);
  const outside = await folder(t);
  await put(path.join(outside, "agent", "SOUL.md"), "STOLEN SOUL");
  await put(path.join(outside, "cat", "x", "SKILL.md"), "STOLEN SKILL");
  await put(path.join(outside, "MEMORY.md"), "STOLEN MEMORY");
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "Hello.");
  await mkdir(path.join(root, "profiles"), { recursive: true });
  await mkdir(path.join(root, "skills"), { recursive: true });
  await mkdir(path.join(root, "memories"), { recursive: true });
  await linkDir(path.join(outside, "agent"), path.join(root, "profiles", "evil"));
  await linkDir(path.join(outside, "cat"), path.join(root, "skills", "linked-category"));
  const fileLinked = await linkFile(path.join(outside, "MEMORY.md"), path.join(root, "memories", "MEMORY.md"));
  const preview = await previewHermes(root, [home]);
  assert.doesNotMatch(JSON.stringify(preview), /STOLEN/);
  const reasons = Object.fromEntries(preview.skipped.map((skip) => [skip.path, skip.reason]));
  assert.equal(reasons["profiles/evil"], "link");
  assert.equal(reasons["skills/linked-category"], "link");
  if (fileLinked) assert.equal(reasons["memories/MEMORY.md"], "link");
  assert.deepEqual(preview.bots.map((bot) => bot.key), ["."]);
});

test("Hermes import re-reads the disk and creates only the picked Bots, with safe file names", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  const created: Array<[string, string]> = [];
  const memory: Array<[string, string]> = [];
  const skills: Array<[string, string]> = [];
  const result = await importWorkspace({ source: "hermes", root, keys: [".", "profiles/coder", "profiles/ghost"], allowedRoots: [home] }, {
    createBot: async ({ name, source }) => { created.push([name, source]); return { slug: name.toLowerCase() }; },
    writeMemory: async (slug, file) => { memory.push([slug, file.name]); },
    writeSkill: async (slug, skill) => { skills.push([slug, skill.name]); },
  });
  assert.deepEqual(created, [["Hermes", "hermes"], ["coder", "hermes"]]);
  assert.deepEqual(memory, [["hermes", "MEMORY.md"], ["hermes", "USER.md"], ["hermes", "USER-root.md"], ["hermes", "2026-12-01.md"], ["coder", "MEMORY.md"]]);
  assert.ok(skills.some(([slug, name]) => slug === "coder" && name === "tdd"));
  assert.deepEqual(result.imported.map((bot) => [bot.key, bot.memory, bot.skills]), [[".", 4, 5], ["profiles/coder", 1, 1]]);
});

/** A workspace import target that records what the importer writes, without a Bot store. */
function recorder() {
  const created: Array<{ name: string; instructions: string; source: string }> = [];
  const memory: Array<[string, string]> = [];
  const skills: Array<[string, string]> = [];
  const target: WorkspaceImportTarget = {
    createBot: async ({ name, instructions, source }) => { created.push({ name, instructions, source }); return { slug: name.toLowerCase() }; },
    writeMemory: async (slug, file) => { memory.push([slug, file.name]); },
    writeSkill: async (slug, skill) => { skills.push([slug, skill.name]); },
  };
  return { created, memory, skills, target };
}

/**
 * `~/.hermes` with a `sena` profile to import and an `alpha` profile that spends the whole import budget on
 * itself: 400 memory files (the file cap) or 20 files of 220 KiB (over the 4 MiB cap).
 */
async function starvedHome(home: string, spent: "files" | "bytes") {
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "You are Hermes.");
  const alpha = path.join(root, "profiles", "alpha", "memories");
  await mkdir(alpha, { recursive: true });
  const notes = spent === "files" ? IMPORT_LIMITS.files : 17;
  const text = spent === "files" ? (n: number) => `Note ${n}.` : () => "x".repeat(IMPORT_LIMITS.fileBytes);
  for (let n = 0; n < notes; n++) await writeFile(path.join(alpha, `${String(n).padStart(3, "0")}.md`), text(n));
  const sena = path.join(root, "profiles", "sena");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  await put(path.join(sena, "memories", "MEMORY.md"), "Sena's notes.");
  for (const name of ["alpha", "beta", "gamma", "delta", "epsilon"]) {
    await put(path.join(sena, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\nSkill ${name}.`);
  }
  return root;
}

for (const spent of ["files", "bytes"] as const) {
  test(`Hermes: importing one profile isn't starved by the import budget another profile spends (${spent})`, async (t) => {
    const home = await folder(t);
    const root = await starvedHome(home, spent);
    const rec = recorder();
    const result = await importWorkspace({ source: "hermes", root, keys: ["profiles/sena"], allowedRoots: [home] }, rec.target);
    assert.deepEqual(rec.created.map((bot) => bot.name), ["sena"], "the picked profile is created");
    assert.deepEqual(rec.memory, [["sena", "MEMORY.md"]], "its memory comes along");
    assert.deepEqual(rec.skills.map(([, name]) => name).sort(), ["alpha", "beta", "delta", "epsilon", "gamma"]);
    assert.deepEqual(result.imported.map((bot) => [bot.key, bot.name, bot.instructions, bot.memory, bot.skills, bot.skippedMemory, bot.skippedSkills]),
      [["profiles/sena", "sena", true, 1, 5, 0, 0]]);
    assert.deepEqual(result.imported[0].skipped, [], "nothing from the other profile is charged to this one");
    assert.deepEqual(result.notImported, []);
    assert.deepEqual(result.failed, []);
  });
}

test("Hermes: a profile the preview limit emptied still shows up, and only a Bot with content is created", async (t) => {
  const home = await folder(t);
  const root = await starvedHome(home, "files");
  const preview = await previewHermes(root, [home]);
  assert.deepEqual(preview.bots.map((bot) => bot.key), [".", "profiles/alpha", "profiles/sena"], "a profile emptied by the limit still offers itself");
  const sena = preview.bots[2];
  assert.deepEqual([sena.instructions, sena.memory.length, sena.skills.length], ["", 0, 0]);
  assert.ok(sena.skipped.some((skip) => skip.path === "profiles/sena/SOUL.md" && skip.reason === "limit"));

  // Picked alone, it gets the whole budget and comes over complete.
  const alone = recorder();
  const one = await importWorkspace({ source: "hermes", root, keys: ["profiles/sena"], allowedRoots: [home] }, alone.target);
  assert.deepEqual(one.imported.map((bot) => [bot.key, bot.memory, bot.skills]), [["profiles/sena", 1, 5]]);

  // Picked together with the greedy profile, it can't be read: no empty Bot is made for it.
  const both = recorder();
  const result = await importWorkspace({ source: "hermes", root, keys: [".", "profiles/alpha", "profiles/sena"], allowedRoots: [home] }, both.target);
  assert.deepEqual(both.created.map((bot) => bot.name), ["Hermes", "alpha"]);
  assert.deepEqual(result.imported.map((bot) => bot.key), [".", "profiles/alpha"]);
  assert.deepEqual(result.notImported.map((bot) => [bot.key, bot.name, bot.reason]), [["profiles/sena", "sena", "limit"]]);
  assert.ok(result.notImported[0].skipped.some((skip) => skip.reason === "limit"), "the reason carries the skips behind it");
});

test("Hermes: import keys pick the home, a profile or the profiles folder, and nothing else is read", async (t) => {
  const home = await folder(t);
  const outside = await folder(t);
  await put(path.join(outside, "SOUL.md"), "STOLEN SOUL");
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "You are the home agent.");
  await put(path.join(root, "memories", "MEMORY.md"), "Home notes.");
  await put(path.join(root, "profiles", "coder", "SOUL.md"), "You write code.");
  await put(path.join(root, "profiles", "coder", "memories", "MEMORY.md"), "Uses pnpm.");
  await put(path.join(root, "profiles", "coder", "skills", "tdd", "SKILL.md"), "Tests first.");
  await linkDir(outside, path.join(root, "profiles", "linked"));

  const onlyHome = recorder();
  const atHome = await importWorkspace({ source: "hermes", root, keys: ["."], allowedRoots: [home] }, onlyHome.target);
  assert.deepEqual(atHome.imported.map((bot) => [bot.key, bot.name, bot.memory, bot.skills]), [[".", "Hermes", 1, 0]]);
  assert.deepEqual(atHome.skipped, [], "the linked profile isn't even looked at, so it leaves no skip behind");

  const onlyCoder = recorder();
  const atCoder = await importWorkspace({ source: "hermes", root, keys: ["profiles/coder", "profiles/coder"], allowedRoots: [home] }, onlyCoder.target);
  assert.deepEqual(onlyCoder.created.map((bot) => bot.name), ["coder"], "a repeated key is imported once");
  assert.deepEqual(atCoder.imported.map((bot) => [bot.memory, bot.skills, bot.instructions]), [[1, 1, true]]);
  assert.deepEqual(atCoder.skipped, []);

  // The profiles folder itself can be the root: keys are then the profile names.
  const atProfiles = recorder();
  const inside = await importWorkspace({ source: "hermes", root: path.join(root, "profiles"), keys: ["coder"], allowedRoots: [home] }, atProfiles.target);
  assert.deepEqual(inside.imported.map((bot) => [bot.key, bot.name]), [["coder", "coder"]]);

  // A linked profile is only reported when it is the one picked.
  const linked = recorder();
  const throughLink = await importWorkspace({ source: "hermes", root, keys: ["profiles/linked"], allowedRoots: [home] }, linked.target);
  assert.deepEqual(linked.created, []);
  assert.deepEqual(throughLink.notImported.map((bot) => [bot.key, bot.name, bot.reason]), [["profiles/linked", "linked", "link"]]);
  assert.deepEqual(throughLink.notImported[0].skipped, [{ path: "profiles/linked", reason: "link" }]);
  assert.doesNotMatch(JSON.stringify(throughLink), /STOLEN SOUL/);

  // Keys that name nothing on disk read nothing and are reported, never resolved as a path.
  const stray = recorder();
  const missing = await importWorkspace({ source: "hermes", root, keys: ["profiles/ghost", "../escape", "profiles/../profiles/coder"], allowedRoots: [home] }, stray.target);
  assert.deepEqual(stray.created, []);
  assert.deepEqual(missing.imported, []);
  assert.deepEqual(missing.notImported.map((bot) => [bot.key, bot.reason]), [["profiles/ghost", "not-found"], ["../escape", "not-found"], ["profiles/../profiles/coder", "not-found"]]);
});

test("Hermes: each skip belongs to its Bot, and only eligible files count as memory or skills", async (t) => {
  const home = await folder(t);
  const outside = await folder(t);
  const sena = path.join(home, ".hermes", "profiles", "sena");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  await put(path.join(sena, "memories", "MEMORY.md"), "Notes.");
  await put(path.join(sena, "memories", "credentials.md"), SECRET);
  await put(path.join(sena, "memories", "huge.md"), "x".repeat(IMPORT_LIMITS.fileBytes + 1));
  await put(path.join(sena, "memory", "photo.png"), "not text");
  await put(path.join(sena, "skills", "weather", "SKILL.md"), "Forecast.");
  await put(path.join(sena, "skills", "heavy", "SKILL.md"), "x".repeat(IMPORT_LIMITS.fileBytes + 1));
  await linkDir(outside, path.join(sena, "skills", "linked-category"));
  const skipped = [
    "profiles/sena/memories/credentials.md:secret",
    "profiles/sena/memories/huge.md:too-large",
    "profiles/sena/memory/photo.png:unsupported",
    "profiles/sena/skills/heavy/SKILL.md:too-large",
    "profiles/sena/skills/linked-category:link",
  ].sort();

  const preview = await previewHermes(path.join(home, ".hermes"), [home]);
  const draft = preview.bots.find((bot) => bot.key === "profiles/sena");
  assert.ok(draft);
  assert.deepEqual(draft.skipped.map((skip) => `${skip.path}:${skip.reason}`).sort(), skipped);
  assert.deepEqual([draft.skippedMemory, draft.skippedSkills], [1, 1], "a secret, an image and a linked category aren't memory or skills");
  assert.deepEqual(preview.skipped.map((skip) => `${skip.path}:${skip.reason}`).sort(), skipped, "once each, not once per Bot and again at the root");

  const rec = recorder();
  const result = await importWorkspace({ source: "hermes", root: path.join(home, ".hermes"), keys: ["profiles/sena"], allowedRoots: [home] }, rec.target);
  assert.deepEqual(result.imported.map((bot) => [bot.memory, bot.skills, bot.skippedMemory, bot.skippedSkills, bot.skipped.length]), [[1, 1, 1, 1, 5]]);
  assert.deepEqual(result.imported[0].skipped.map((skip) => `${skip.path}:${skip.reason}`).sort(), skipped);
  assert.deepEqual(result.notImported, []);
});

test("Hermes: an enormous skipped list is capped and says so", async (t) => {
  const home = await folder(t);
  const sena = path.join(home, ".hermes", "profiles", "sena");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  await put(path.join(sena, "memory", "notes.md"), "Kept.");
  await mkdir(path.join(sena, "memory"), { recursive: true });
  for (let n = 0; n < IMPORT_LIMITS.skipped + 100; n++) await writeFile(path.join(sena, "memory", `photo-${n}.png`), "not text");
  // A clean profile read after the skip cap was hit is not falsely marked as truncated.
  await put(path.join(home, ".hermes", "profiles", "zeta", "SOUL.md"), "You are Zeta.");
  const preview = await previewHermes(path.join(home, ".hermes"), [home]);
  assert.equal(preview.skipped.length, IMPORT_LIMITS.skipped);
  assert.equal(preview.skippedTruncated, true);
  const draft = preview.bots.find((bot) => bot.key === "profiles/sena");
  const zeta = preview.bots.find((bot) => bot.key === "profiles/zeta");
  assert.ok(draft && zeta);
  assert.equal(draft.skipped.length, IMPORT_LIMITS.skipped);
  assert.equal(draft.skippedTruncated, true);
  assert.equal(draft.skippedMemory, 0, "images are not memory files");
  assert.equal(zeta.skippedTruncated, undefined, "a clean Bot after a truncated one keeps its own flag unset");
  const result = await importWorkspace({ source: "hermes", root: path.join(home, ".hermes"), keys: ["profiles/sena"], allowedRoots: [home] }, recorder().target);
  assert.equal(result.imported[0].skipped.length, IMPORT_LIMITS.skipped);
  assert.equal(result.imported[0].skippedTruncated, true);
  assert.equal(result.skippedTruncated, true);
});

test("Hermes: a profile emptied by the limit after the skip list is full still surfaces with accurate counts", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".hermes");
  const alpha = path.join(root, "profiles", "alpha");
  await mkdir(path.join(alpha, "memories"), { recursive: true });
  for (let n = 0; n < IMPORT_LIMITS.files; n++) await writeFile(path.join(alpha, "memories", `${String(n).padStart(3, "0")}.md`), `Note ${n}.`);
  for (let n = 0; n < IMPORT_LIMITS.skipped + 20; n++) await writeFile(path.join(alpha, "memories", `img-${n}.png`), "x");
  const sena = path.join(root, "profiles", "sena");
  await put(path.join(sena, "SOUL.md"), "You are Sena.");
  await put(path.join(sena, "memories", "MEMORY.md"), "Notes.");
  await put(path.join(sena, "skills", "tdd", "SKILL.md"), "Tests first.");

  const preview = await previewHermes(root, [home]);
  const draft = preview.bots.find((bot) => bot.key === "profiles/sena");
  assert.ok(draft, "sena still shows up in preview even after the 500-entry skip list filled up");
  assert.equal(draft.skippedTruncated, true);
  assert.equal(draft.skippedMemory, 1);
  assert.equal(draft.skippedSkills, 1);

  const both = await importWorkspace({ source: "hermes", root, keys: ["profiles/alpha", "profiles/sena"], allowedRoots: [home] }, recorder().target);
  assert.deepEqual(both.notImported.map((bot) => [bot.key, bot.reason, bot.skippedTruncated]), [["profiles/sena", "limit", true]]);
});

test("Hermes: a file is read within the per-file size and the whole budget, whatever it does while reading", async (t) => {
  const home = await folder(t);
  const sena = path.join(home, ".hermes", "profiles", "sena");
  const soul = "You are Sena.";
  await put(path.join(sena, "SOUL.md"), soul);
  // A file of exactly the per-file cap is read whole.
  await put(path.join(sena, "memories", "a-exact.md"), "x".repeat(IMPORT_LIMITS.fileBytes));
  // Then files that fill what the budget has left, down to the last byte.
  const left = IMPORT_LIMITS.totalBytes - IMPORT_LIMITS.fileBytes - soul.length;
  for (let n = 0, room = left; room > 0; n++, room = left - n * IMPORT_LIMITS.fileBytes) {
    const size = Math.min(IMPORT_LIMITS.fileBytes, room);
    await put(path.join(sena, "memories", `b${String(n).padStart(2, "0")}.md`), "x".repeat(size));
    if (size < IMPORT_LIMITS.fileBytes) break;
  }
  await put(path.join(sena, "memories", "zz-after-budget.md"), "x");
  await put(path.join(sena, "memories", "zz-over.md"), "x".repeat(IMPORT_LIMITS.fileBytes + 1));
  const preview = await previewHermes(path.join(home, ".hermes"), [home]);
  const draft = preview.bots.find((bot) => bot.key === "profiles/sena");
  assert.ok(draft);
  assert.equal(draft.memory.find((file) => file.name === "a-exact.md")?.text.length, IMPORT_LIMITS.fileBytes, "a file of exactly the cap is read whole");
  const reasons = Object.fromEntries(draft.skipped.map((skip) => [skip.path, skip.reason]));
  assert.equal(reasons["profiles/sena/memories/zz-after-budget.md"], "limit", "the file the spent budget can't take");
  assert.equal(reasons["profiles/sena/memories/zz-over.md"], "too-large", "the per-file cap comes first");
  assert.equal(draft.skippedMemory, 2);
  const read = draft.memory.reduce((total, file) => total + Buffer.byteLength(file.text), 0) + soul.length;
  assert.ok(read <= IMPORT_LIMITS.totalBytes, `read ${read} bytes, within the ${IMPORT_LIMITS.totalBytes} budget`);
});

test("Hermes: a Bot that can't be saved leaves the others imported", async (t) => {
  const home = await folder(t);
  const root = await hermesHome(home);
  const created: string[] = [];
  const result = await importWorkspace({ source: "hermes", root, keys: [".", "profiles/coder", "profiles/writer"], allowedRoots: [home] }, {
    createBot: async ({ name }) => {
      if (name === "coder") throw Object.assign(new Error("A Bot with that name already exists."), { status: 409 });
      created.push(name);
      return { slug: name.toLowerCase() };
    },
    writeMemory: async () => {},
    writeSkill: async () => {},
  });
  assert.deepEqual(created, ["Hermes", "Quill"]);
  assert.deepEqual(result.imported.map((bot) => bot.key), [".", "profiles/writer"]);
  assert.deepEqual(result.failed.map((bot) => [bot.key, bot.name, bot.slug, bot.error]), [["profiles/coder", "coder", undefined, "A Bot with that name already exists."]]);

  const half = await importWorkspace({ source: "hermes", root, keys: [".", "profiles/coder"], allowedRoots: [home] }, {
    createBot: async ({ name }) => ({ slug: name.toLowerCase() }),
    writeMemory: async (slug) => { if (slug === "coder") throw new Error("ENOSPC: no space left on device"); },
    writeSkill: async () => {},
  });
  assert.deepEqual(half.imported.map((bot) => bot.key), ["."], "what was written before the failure stays imported");
  assert.deepEqual(half.failed.map((bot) => [bot.key, bot.slug, bot.error]), [["profiles/coder", "coder", "Couldn't save all files for this Bot."]]);
});

test("workspace import route only takes a sane list of keys", async (t) => {
  const home = await folder(t);
  const root = path.join(home, ".hermes");
  await put(path.join(root, "SOUL.md"), "You are Hermes.");
  await put(path.join(root, "profiles", "coder", "SOUL.md"), "You write code.");
  const post = async (value: unknown) => {
    const answers: Array<{ status: number; body: Record<string, unknown> }> = [];
    const routes = createImportRoutes({
      rpc: {} as never,
      mcpNames: async () => [],
      saveMcp: async () => ({}),
      adoptSession: async () => ({ slug: "adopted" }),
      workspace: recorder().target,
      allowedRoots: [home],
      send: (_res, status, body) => { answers.push({ status, body: body as Record<string, unknown> }); },
      readBody: async () => value,
      requireJson: () => {},
    });
    assert.ok(await routes.handle({ method: "POST" } as never, {} as never, new URL("http://gateway.test/api/import/workspace")));
    return answers[0];
  };
  assert.deepEqual(await post({ source: "hermes", root, keys: [] }), { status: 400, body: { error: "Choose at least one Bot to import." } });
  assert.deepEqual(await post({ source: "hermes", root }), { status: 400, body: { error: "Choose at least one Bot to import." } });
  const tooMany = await post({ source: "hermes", root, keys: Array.from({ length: IMPORT_LIMITS.bots + 1 }, (_, n) => `profiles/p${n}`) });
  assert.equal(tooMany.status, 400);
  assert.match(String(tooMany.body.error), /up to 50 Bots/);
  for (const keys of [[".", 42], [".", ""], [".", "x".repeat(201)], [".", "  "]]) {
    const answer = await post({ source: "hermes", root, keys });
    assert.equal(answer.status, 400, `rejects ${JSON.stringify(keys)}`);
  }
  assert.equal((await post({ source: "vercel", root, keys: ["."] })).status, 400);
  const ok = await post({ source: "hermes", root, keys: [".", "profiles/coder", "."] });
  assert.equal(ok.status, 200);
  assert.deepEqual((ok.body.imported as Array<{ key: string }>).map((bot) => bot.key), [".", "profiles/coder"], "a repeated key is imported once");
});

test("secret-looking file names are recognised", () => {
  for (const name of [".env", ".env.local", "prod.env", "auth.json", "state.db", "state.db-wal", "credentials", "credentials.json", "id.pem", "deploy.key", "cache.sqlite", "x.sqlite3"]) {
    assert.ok(isSecretFileName(name), name);
  }
  for (const name of ["MEMORY.md", "USER.md", "SOUL.md", "notes.txt", "keyboard.md", "environment.md"]) assert.ok(!isSecretFileName(name), name);
});

test("names and file names from other workspaces are made safe", () => {
  assert.equal(nameFromIdentity("# Nova\nA helper.", "fallback"), "Nova");
  assert.equal(nameFromIdentity("Name: Bolt", "fallback"), "Bolt");
  assert.equal(nameFromIdentity(null, "fallback"), "fallback");
  assert.equal(safeFileName("../../etc/passwd", ".md"), "passwd.md");
  assert.equal(safeFileName("..\\..\\boot.ini", ".md"), "boot.ini.md");
  assert.equal(safeFileName(".hidden.md", ".md"), "hidden.md");
  assert.equal(safeFileName("weather", ""), "weather");
});
