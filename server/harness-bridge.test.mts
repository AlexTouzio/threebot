import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, readlink, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBotWorkspace, type BotWorkspaceDeps } from "./bot-workspace.mts";
import { antigravityBridgeStatus, antigravityBridgeStatusLines, antigravityConfigPath, BRIDGE_COMMAND_MISSING, installAntigravityBridge, syncT3AntigravityBridge, uninstallAntigravityBridge } from "./harness-bridge.mts";

async function fixture() {
  const home = await mkdtemp(path.join(tmpdir(), "threebot-harness-bridge-"));
  const configPath = path.join(home, ".gemini", "config", "mcp_config.json");
  const bridgePath = path.join(home, "repo", "server", "threebot-mcp-bridge.mts");
  await mkdir(path.dirname(configPath), { recursive: true });
  await mkdir(path.dirname(bridgePath), { recursive: true });
  await writeFile(bridgePath, "// bridge\n");
  await writeFile(configPath, JSON.stringify({ mcpServers: { other: { command: "other" } }, keep: true }, null, 2));
  return { home, configPath, bridgePath };
}

test("the Antigravity bridge installer merges, backs up and is idempotent", async () => {
  const { home, configPath, bridgePath } = await fixture();
  assert.equal(antigravityConfigPath({ home }), configPath);
  const before = await antigravityBridgeStatus({ home, bridgePath });
  assert.equal(before.installed, false);
  assert.deepEqual(before.otherServers, ["other"]);

  const installed = await installAntigravityBridge({ home, bridgePath, now: new Date("2026-11-09T12:00:00Z") });
  assert.equal(installed.changed, true);
  assert.equal(installed.status.installed, true);
  assert.ok(installed.backup);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(config.mcpServers.threebot, { command: "node", args: [bridgePath] });
  assert.deepEqual(config.mcpServers.other, { command: "other" });
  assert.equal(config.keep, true);

  const again = await installAntigravityBridge({ home, bridgePath });
  assert.equal(again.changed, false);
  assert.equal(again.backup, null);
});

test("uninstall removes only the Threebot entry", async () => {
  const { home, configPath, bridgePath } = await fixture();
  await installAntigravityBridge({ home, bridgePath });
  const removed = await uninstallAntigravityBridge({ home, bridgePath });
  assert.equal(removed.changed, true);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.mcpServers.threebot, undefined);
  assert.deepEqual(config.mcpServers.other, { command: "other" });
  const status = await antigravityBridgeStatus({ home, bridgePath });
  assert.equal(status.installed, false);
});

test("a malformed Antigravity config is refused instead of overwritten", async () => {
  const { home, configPath, bridgePath } = await fixture();
  await writeFile(configPath, "{ not json");
  await assert.rejects(() => installAntigravityBridge({ home, bridgePath }), /not valid JSON/u);
  assert.equal(await readFile(configPath, "utf8"), "{ not json");
});

test("GEMINI_HOME in the environment does not override an explicit home directory", () => {
  const envWithGemini = { GEMINI_HOME: "/env/gemini" } as NodeJS.ProcessEnv;
  assert.equal(
    antigravityConfigPath({ home: "/custom/home", env: envWithGemini }),
    path.join("/custom/home", ".gemini", "config", "mcp_config.json")
  );
  assert.equal(
    antigravityConfigPath({ env: envWithGemini }),
    path.join("/env/gemini", "config", "mcp_config.json")
  );
});

async function t3Fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "threebot-t3-antigravity-"));
  const t3StateDir = path.join(root, "t3", "userdata");
  const userHome = path.join(root, "home");
  const profile = (name: string) => path.join(t3StateDir, "providers", "antigravity", name, "config", "mcp_config.json");
  const options = { t3StateDir, userHome, bridgePath: "/opt/threebot/server/threebot-mcp-bridge.mts", command: "/usr/local/bin/node" };
  const bridge = { command: options.command, args: [options.bridgePath] };
  const read = async (file: string) => JSON.parse(await readFile(file, "utf8"));
  return { root, t3StateDir, userHome, profile, options, bridge, read };
}

test("the gateway puts the bridge in each T3 Antigravity profile, keeping other servers, idempotently", async () => {
  const { root, profile, options, bridge, read } = await t3Fixture();
  await mkdir(path.dirname(profile("a")), { recursive: true });
  await writeFile(profile("a"), JSON.stringify({ mcpServers: { hermes: { command: "python3" } } }));
  await mkdir(path.join(path.dirname(profile("b")), ".."), { recursive: true });

  const first = await syncT3AntigravityBridge(options);
  assert.deepEqual(first, { changed: [profile("a"), profile("b")], failed: [] });
  assert.deepEqual(await read(profile("a")), { mcpServers: { hermes: { command: "python3" }, threebot: bridge } });
  assert.deepEqual(await read(profile("b")), { mcpServers: { threebot: bridge } });
  assert.doesNotMatch(await readFile(profile("a"), "utf8"), /Bearer|token/iu);

  assert.deepEqual(await syncT3AntigravityBridge(options), { changed: [], failed: [] });
  // A moved install or Node is picked up on the next sync.
  const moved = await syncT3AntigravityBridge({ ...options, bridgePath: "/new/threebot-mcp-bridge.mts" });
  assert.deepEqual(moved.changed, [profile("a"), profile("b")]);
  await rm(root, { recursive: true, force: true });
});

test("the gateway replaces a versioned Node command with the stable PATH entry", async (t) => {
  const { root, t3StateDir, profile, read } = await t3Fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const kegBin = path.join(root, "Cellar", "node", "26.0.0", "bin");
  const node = process.platform === "win32" ? "node.exe" : "node";
  const kegNode = path.join(kegBin, node);
  const configPath = profile("default");
  await mkdir(kegBin, { recursive: true });
  await writeFile(kegNode, "");
  await symlink(kegBin, bin, "junction");
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify({ mcpServers: { threebot: { command: kegNode } } }));

  const { execPath, env } = process;
  t.after(() => { process.execPath = execPath; process.env = env; });
  process.execPath = kegNode;
  process.env = { ...env, PATH: bin, T3_STATE_DIR: t3StateDir, THREEBOT_ALLOW_GLOBAL_CONFIG: "0" };
  const botsRoot = path.join(root, "bots");
  const workspace = createBotWorkspace({
    here: root, dataRoot: root, appDir: root, botsRoot, vaultKeyFile: path.join(root, "vault.key"),
    botMcpUrl: "http://127.0.0.1/mcp/bot", botMcpToken: "test-token",
    db: { getMeta: (_key: string): string | null => null }, executorLabOn: async (): Promise<boolean> => false,
  } as BotWorkspaceDeps);
  const botDir = path.join(botsRoot, "example");
  await mkdir(botDir, { recursive: true });
  const expected = {
    command: path.join(bin, node), args: [path.join(root, "threebot-mcp-bridge.mjs")],
  };
  await workspace.writeMcpConfig(botDir, "example");
  assert.deepEqual((await read(configPath)).mcpServers.threebot, expected);

  const newKegBin = path.join(root, "Cellar", "node", "26.1.0", "bin");
  await mkdir(newKegBin, { recursive: true });
  await writeFile(path.join(newKegBin, node), "");
  await rm(bin, { recursive: true });
  await symlink(newKegBin, bin, "junction");
  await rm(kegNode);
  await workspace.writeMcpConfig(botDir, "example");
  assert.deepEqual((await read(configPath)).mcpServers.threebot, expected);
});

test("a profile linked to ~/.gemini is written through the link, and an empty one is linked like T3 does", { skip: process.platform === "win32" }, async () => {
  const { root, userHome, profile, options, bridge, read } = await t3Fixture();
  const userConfig = path.join(userHome, ".gemini", "config", "mcp_config.json");
  await mkdir(path.dirname(userConfig), { recursive: true });
  await writeFile(userConfig, JSON.stringify({ mcpServers: { unity: { serverUrl: "http://127.0.0.1:8080/mcp" } } }));
  await mkdir(path.dirname(profile("linked")), { recursive: true });
  await symlink(userConfig, profile("linked"));
  await mkdir(path.dirname(profile("empty")), { recursive: true });
  await writeFile(profile("empty"), "");

  const result = await syncT3AntigravityBridge(options);
  assert.equal(result.changed.length, 1);
  assert.equal((await lstat(profile("linked"))).isSymbolicLink(), true);
  assert.equal(await readlink(profile("empty")), userConfig);
  assert.deepEqual(await read(userConfig), { mcpServers: { unity: { serverUrl: "http://127.0.0.1:8080/mcp" }, threebot: bridge } });
  await rm(root, { recursive: true, force: true });
});

test("a global ~/.gemini entry that still runs the TypeScript bridge moves to the .mjs; any other is left alone", async () => {
  const { root, userHome, options, bridge, read } = await t3Fixture();
  const userConfig = path.join(userHome, ".gemini", "config", "mcp_config.json");
  await mkdir(path.dirname(userConfig), { recursive: true });
  await writeFile(userConfig, JSON.stringify({ mcpServers: { threebot: { command: "node", args: ["/old/server/threebot-mcp-bridge.mts"] }, other: { command: "x" } } }));
  const result = await syncT3AntigravityBridge(options);
  assert.equal(result.changed.length, 1);
  assert.deepEqual((await read(userConfig)).mcpServers, { threebot: bridge, other: { command: "x" } });
  // Already migrated, or pointing somewhere of the user's own: untouched.
  assert.deepEqual(await syncT3AntigravityBridge(options), { changed: [], failed: [] });
  await writeFile(userConfig, JSON.stringify({ mcpServers: { threebot: { command: "node", args: ["/custom/bridge.js"] } } }));
  assert.deepEqual(await syncT3AntigravityBridge(options), { changed: [], failed: [] });
  await rm(root, { recursive: true, force: true });
});

test("no T3 Antigravity profile means nothing is written, and a broken file is left alone", async () => {
  const { root, profile, options } = await t3Fixture();
  assert.deepEqual(await syncT3AntigravityBridge(options), { changed: [], failed: [] });
  await mkdir(path.dirname(profile("bad")), { recursive: true });
  await writeFile(profile("bad"), "{ nope");
  // Windows needs elevation for file symlinks.
  const posix = process.platform !== "win32";
  if (posix) {
    await mkdir(path.dirname(profile("dangling")), { recursive: true });
    await symlink(path.join(root, "gone.json"), profile("dangling"));
  }
  await mkdir(path.dirname(profile("good")), { recursive: true });
  await writeFile(profile("good"), "{}");
  // One broken profile never stops the others.
  assert.deepEqual(await syncT3AntigravityBridge(options), { changed: [profile("good")], failed: [...(posix ? [profile("dangling")] : []), profile("bad")] });
  assert.equal(await readFile(profile("bad"), "utf8"), "{ nope");
  await rm(root, { recursive: true, force: true });
});

async function entryFixture(command: string) {
  const { home, configPath, bridgePath } = await fixture();
  await writeFile(configPath, JSON.stringify({ mcpServers: { threebot: { command, args: [bridgePath] } } }));
  return { home, configPath, bridgePath };
}

test("status reports the command the installed entry runs and whether it resolves", async () => {
  const { home } = await fixture();
  const bridgePath = path.join(home, "bridge.mjs");
  const missing = await antigravityBridgeStatus({ home, bridgePath });
  assert.equal(missing.command, null);
  assert.equal(missing.commandResolves, false);

  const installed = await installAntigravityBridge({ home, bridgePath, command: process.execPath });
  assert.equal(installed.status.command, process.execPath);
  assert.equal(installed.status.commandResolves, true);
});

test("an absolute command that no longer exists is flagged, and install heals it", async () => {
  const { home, bridgePath } = await fixture();
  const keg = path.join(home, "Cellar", "node", "26.0.0", "bin", "node");
  const { configPath } = await entryFixture(keg);
  const status = await antigravityBridgeStatus({ home, env: { PATH: "" }, configPath, bridgePath });
  assert.equal(status.command, keg);
  assert.equal(status.commandResolves, false);
  assert.deepEqual(antigravityBridgeStatusLines(status), [
    `Command: ${keg}`,
    'Status: installed, but the command no longer exists — run "threebot bridge install" to point it at this node.',
  ]);

  const healed = await installAntigravityBridge({ home, configPath, bridgePath, command: process.execPath });
  assert.equal(healed.changed, true);
  assert.equal(healed.status.command, process.execPath);
  assert.equal(healed.status.commandResolves, true);
  assert.deepEqual(antigravityBridgeStatusLines(healed.status), [`Command: ${process.execPath}`, "Status: installed"]);
});

test("a bare command is looked up on the injected PATH", async () => {
  const { home, bridgePath } = await fixture();
  const bin = path.join(home, "bin");
  const name = process.platform === "win32" ? "node.exe" : "node";
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, name), "");

  const { configPath } = await entryFixture("node");
  const found = await antigravityBridgeStatus({ home, env: { PATH: bin }, configPath, bridgePath });
  assert.equal(found.command, "node");
  assert.equal(found.commandResolves, true);

  const absent = await antigravityBridgeStatus({ home, env: { PATH: path.join(home, "empty") }, configPath, bridgePath });
  assert.equal(absent.commandResolves, false);
  assert.deepEqual(antigravityBridgeStatusLines(absent), ["Command: node", BRIDGE_COMMAND_MISSING]);
});

test("status lines name the command and keep the plain status when nothing is wrong", async () => {
  const { home, bridgePath } = await fixture();
  const status = await antigravityBridgeStatus({ home, bridgePath });
  assert.deepEqual(antigravityBridgeStatusLines(status), ["Status: not installed"]);
  assert.deepEqual(
    antigravityBridgeStatusLines({ ...status, installed: true, command: "node", commandResolves: true }),
    ["Command: node", "Status: installed"]
  );
  assert.deepEqual(antigravityBridgeStatusLines({ ...status, installed: false, bridgeExists: false }), ["Status: not installed (bridge file missing)"]);
});
