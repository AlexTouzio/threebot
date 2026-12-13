import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { resolveEffectiveSkills } from "./bot-skills-effective.mts";

const roots: string[] = [];
after(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });

/** A throwaway Bot workspace plus the user's own home, so nothing reads this machine's real folders. */
async function lab() {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-skills-effective-"));
  roots.push(root);
  const workspace = path.join(root, "bot");
  const home = path.join(root, "home");
  await mkdir(workspace, { recursive: true });
  await mkdir(home, { recursive: true });
  return { workspace, home };
}

async function skill(base: string, folder: string, slug: string, name = slug) {
  const dir = path.join(base, ...folder.split("/"), slug);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${slug} description\n---\n\nBody.\n`);
}

test("a Bot's canonical skills are listed once, enforced, and shadow their projected copies", async () => {
  const { workspace, home } = await lab();
  await skill(workspace, ".bot/skills", "demo", "Demo skill");
  // The copies Threebot projects are not a second entry.
  await skill(workspace, ".agents/skills", "demo");
  await skill(workspace, ".claude/skills", "demo");
  const result = await resolveEffectiveSkills({ workspaceRoot: workspace, home });
  assert.equal(result.incomplete, false);
  assert.equal(result.skills.length, 1);
  const [demo] = result.skills;
  assert.equal(demo.slug, "demo");
  assert.equal(demo.title, "Demo skill");
  assert.equal(demo.origin, "bot");
  assert.equal(demo.enforcement, "enforced");
  assert.equal(demo.source, ".bot/skills/demo");
  assert.deepEqual(demo.harnesses, ["claude", "codex", "pi", "antigravity"]);
  assert.equal(demo.disabled, false);
});

test("the same name in two workspace folders is one skill its harnesses both read", async () => {
  const { workspace, home } = await lab();
  await skill(workspace, ".agents/skills", "shared-name");
  await skill(workspace, ".claude/skills", "shared-name");
  const result = await resolveEffectiveSkills({ workspaceRoot: workspace, home });
  assert.equal(result.skills.length, 1);
  assert.deepEqual(result.skills[0].harnesses, ["claude", "codex", "pi", "antigravity"]);
});

test("each harness folder maps to the harnesses that read it", async () => {
  const { workspace, home } = await lab();
  await skill(workspace, ".claude/skills", "claude-only");
  await skill(workspace, ".agents/skills", "agents-only");
  await skill(workspace, ".codex/skills", "codex-only");
  await skill(workspace, ".pi/skills", "pi-only");
  const byS = Object.fromEntries((await resolveEffectiveSkills({ workspaceRoot: workspace, home })).skills.map((entry) => [entry.slug, entry]));
  assert.deepEqual(byS["claude-only"].harnesses, ["claude"]);
  assert.deepEqual(byS["agents-only"].harnesses, ["codex", "pi", "antigravity"]);
  assert.deepEqual(byS["codex-only"].harnesses, ["codex"]);
  assert.deepEqual(byS["pi-only"].harnesses, ["pi"]);
  // A workspace copy is not Threebot's to project, so it is advice, not enforcement.
  assert.equal(byS["claude-only"].enforcement, "suggested");
  assert.equal(byS["claude-only"].origin, "bot");
});

test("an adopted Bot's loose harness skills come from its project", async () => {
  const { workspace, home } = await lab();
  await skill(workspace, ".claude/skills", "house-style");
  await skill(workspace, ".bot/skills", "owned");
  const result = await resolveEffectiveSkills({ workspaceRoot: workspace, home, adopted: true });
  const byS = Object.fromEntries(result.skills.map((entry) => [entry.slug, entry]));
  assert.equal(byS["house-style"].origin, "project");
  assert.equal(byS["owned"].origin, "bot");
});

test("the user's own folders are inherited by name, and a Bot copy of the same name wins", async () => {
  const { workspace, home } = await lab();
  await skill(home, ".claude/skills", "global-skill");
  await skill(home, ".codex/skills", "codex-global");
  await skill(workspace, ".bot/skills", "global-skill");
  const result = await resolveEffectiveSkills({ workspaceRoot: workspace, home });
  const byS = Object.fromEntries(result.skills.map((entry) => [entry.slug, entry]));
  assert.equal(byS["global-skill"].origin, "bot");
  assert.equal(byS["global-skill"].enforcement, "enforced");
  assert.equal(byS["codex-global"].origin, "user");
  assert.equal(byS["codex-global"].enforcement, "suggested");
  assert.deepEqual(byS["codex-global"].harnesses, ["codex"]);
  const shadowed = result.shadowed.find((entry) => entry.slug === "global-skill");
  assert.ok(shadowed, "the user copy is reported as shadowed, not silently dropped");
  assert.equal(shadowed.origin, "user");
});

test("a shared-library skill is enforced, and a Bot skill of the same name shadows it", async () => {
  const { workspace, home } = await lab();
  await skill(workspace, ".bot/skills", "both");
  const shared = [{ slug: "both", title: "Both", description: "" }, { slug: "library", title: "Library", description: "From the library" }];
  const result = await resolveEffectiveSkills({ workspaceRoot: workspace, home, shared });
  const byS = Object.fromEntries(result.skills.map((entry) => [entry.slug, entry]));
  assert.equal(byS.library.origin, "shared");
  assert.equal(byS.library.enforcement, "enforced");
  assert.equal(byS.both.origin, "bot");
  assert.equal(result.skills.filter((entry) => entry.slug === "both").length, 1, "a Bot skill and a shared copy of the same name are one row");
});

test("plugin skills and harness defaults are reported as their own origins", async () => {
  const { workspace, home } = await lab();
  await skill(home, ".claude/plugins/cache/marketplace/plugin-one/skills", "plugin-skill");
  await skill(home, ".gemini/antigravity/builtin/skills", "builtin-skill");
  const result = await resolveEffectiveSkills({ workspaceRoot: workspace, home });
  const byS = Object.fromEntries(result.skills.map((entry) => [entry.slug, entry]));
  assert.equal(byS["plugin-skill"].origin, "plugin");
  assert.deepEqual(byS["plugin-skill"].harnesses, ["claude"]);
  assert.equal(byS["plugin-skill"].enforcement, "suggested");
  assert.equal(byS["builtin-skill"].origin, "harness");
  assert.deepEqual(byS["builtin-skill"].harnesses, ["antigravity"]);
});

test("a Claude-only workspace copy does not hide the user's Codex copy of the same name", async () => {
  // The maintainer's regression case: the harnesses do not intersect, so both copies are loaded.
  const { workspace, home } = await lab();
  await skill(workspace, ".claude/skills", "demo", "Workspace Claude");
  await skill(home, ".agents/skills", "demo", "Home Codex");
  const result = await resolveEffectiveSkills({ workspaceRoot: workspace, home });
  const demo = result.skills.filter((entry) => entry.slug === "demo");
  assert.equal(demo.length, 2, "one row per origin that a harness actually loads");
  assert.deepEqual(demo.find((entry) => entry.origin === "user")?.harnesses, ["codex", "pi", "antigravity"]);
  assert.equal(demo.find((entry) => entry.origin === "user")?.title, "Home Codex");
  assert.deepEqual(demo.find((entry) => entry.origin === "bot")?.harnesses, ["claude"]);
});

test("one origin's folders that declare different names under one folder name are two rows", async () => {
  const { workspace, home } = await lab();
  await skill(home, ".claude/skills", "deploy");
  await skill(home, ".codex/skills", "deploy", "prod-deploy");
  await skill(workspace, ".claude/skills", "notes");
  await skill(workspace, ".codex/skills", "notes", "team-notes");
  const result = await resolveEffectiveSkills({ workspaceRoot: workspace, home });
  const rows = (slug: string) => result.skills.filter((entry) => entry.slug === slug).map((entry) => [entry.origin, entry.title, entry.source, entry.harnesses]);
  assert.deepEqual(rows("deploy"), [
    ["user", "deploy", "~/.claude/skills/deploy", ["claude"]],
    ["user", "prod-deploy", "~/.codex/skills/deploy", ["codex"]],
  ]);
  assert.deepEqual(rows("notes"), [
    ["bot", "notes", ".claude/skills", ["claude"]],
    ["bot", "team-notes", ".codex/skills", ["codex"]],
  ]);
  assert.deepEqual(result.shadowed, []);
});

test("turning off a managed copy lets the inherited copy behind it show through", async () => {
  const { workspace, home } = await lab();
  await skill(workspace, ".bot/skills", "demo");
  await skill(home, ".agents/skills", "demo", "Home Codex");
  await skill(workspace, ".claude/skills", "demo", "Workspace Claude");
  const result = await resolveEffectiveSkills({ workspaceRoot: workspace, home, disabled: ["demo"] });
  const demo = result.skills.filter((entry) => entry.slug === "demo");
  // The turned-off row stays, so the owner can turn it back on; the copies the harnesses fall back to are shown too.
  assert.equal(demo.find((entry) => entry.origin === "bot" && entry.enforcement === "enforced")?.disabled, true);
  assert.deepEqual(demo.find((entry) => entry.origin === "user")?.harnesses, ["codex", "pi", "antigravity"]);
  assert.deepEqual(demo.filter((entry) => entry.origin === "bot" && entry.enforcement === "suggested").map((entry) => entry.harnesses), [["claude"]]);
});

test("a disabled slug only ever affects an enforced copy", async () => {
  const { workspace, home } = await lab();
  await skill(workspace, ".bot/skills", "off");
  await skill(workspace, ".claude/skills", "loose");
  await skill(home, ".claude/skills", "global-skill");
  const result = await resolveEffectiveSkills({ workspaceRoot: workspace, home, disabled: ["off", "loose", "global-skill", "not-here"] });
  const byS = Object.fromEntries(result.skills.map((entry) => [entry.slug, entry]));
  assert.equal(byS.off.disabled, true);
  assert.equal(byS.loose.disabled, false);
  assert.equal(byS["global-skill"].disabled, false);
});

test("a workspace that is gone is incomplete, never a Bot with no skills", async () => {
  const { workspace, home } = await lab();
  const result = await resolveEffectiveSkills({ workspaceRoot: path.join(workspace, "gone"), home });
  assert.deepEqual(result, { skills: [], shadowed: [], incomplete: true });
});

test("missing folders are an empty list, not an incomplete one", async () => {
  const { workspace, home } = await lab();
  const result = await resolveEffectiveSkills({ workspaceRoot: workspace, home });
  assert.deepEqual(result, { skills: [], shadowed: [], incomplete: false });
});
