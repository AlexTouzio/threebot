// Install the Antigravity host bridge. Antigravity reads MCP servers only from
// $GEMINI_HOME/config/mcp_config.json. The CLI writes ~/.gemini's; the gateway keeps the entry in
// each T3 Antigravity profile, which T3 uses as GEMINI_HOME. The entry holds no token.
import { existsSync, promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export type HarnessBridgeOptions = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  bridgePath: string;
  now?: Date;
  /** Write this file instead of the one under GEMINI_HOME. */
  configPath?: string;
  /** The Node that runs the bridge. Defaults to `node` on PATH. */
  command?: string;
};

export type HarnessBridgeStatus = {
  configPath: string;
  bridgePath: string;
  configExists: boolean;
  bridgeExists: boolean;
  installed: boolean;
  otherServers: string[];
};

/**
 * The bridge file every harness config points at: plain JavaScript, so each per-Bot process skips
 * Node's TypeScript stripper (threebot-mcp-bridge.mts only re-exports it for older configs).
 */
export const BRIDGE_FILE = "threebot-mcp-bridge.mjs";

type McpConfig = { mcpServers?: Record<string, unknown>; [key: string]: unknown };

function geminiHome(home: string | undefined, env: NodeJS.ProcessEnv): string {
  if (home !== undefined) return path.join(home, ".gemini");
  return env.GEMINI_HOME ?? path.join(homedir(), ".gemini");
}

export function antigravityConfigPath({ home, env = process.env }: { home?: string; env?: NodeJS.ProcessEnv } = {}): string {
  return path.join(geminiHome(home, env), "config", "mcp_config.json");
}

async function readConfig(file: string): Promise<McpConfig> {
  let raw = "";
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { mcpServers: {} };
    throw error;
  }
  if (!raw.trim()) return { mcpServers: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error(`${file} is not valid JSON; fix it before installing the bridge.`), { status: 1 });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error(`${file} must contain a JSON object.`), { status: 1 });
  }
  const config = parsed as McpConfig;
  if (config.mcpServers !== undefined && (!config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers))) {
    throw Object.assign(new Error(`${file}: mcpServers must be an object.`), { status: 1 });
  }
  return { ...config, mcpServers: config.mcpServers ?? {} };
}

async function writeConfig(file: string, config: McpConfig, now: Date): Promise<string | null> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  let backup: string | null = null;
  if (existsSync(file)) {
    backup = `${file}.bak-threebot-${now.toISOString().replace(/[:.]/gu, "-")}`;
    await fs.copyFile(file, backup);
  }
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temp, file);
  await fs.chmod(file, 0o600).catch(() => {});
  return backup;
}

export async function antigravityBridgeStatus(options: HarnessBridgeOptions): Promise<HarnessBridgeStatus> {
  const configPath = options.configPath ?? antigravityConfigPath({ home: options.home, env: options.env });
  const config = await readConfig(configPath);
  const servers = Object.keys(config.mcpServers ?? {});
  return {
    configPath,
    bridgePath: options.bridgePath,
    configExists: existsSync(configPath),
    bridgeExists: existsSync(options.bridgePath),
    installed: servers.includes("threebot"),
    otherServers: servers.filter((name) => name !== "threebot"),
  };
}

export async function installAntigravityBridge(options: HarnessBridgeOptions): Promise<{ changed: boolean; status: HarnessBridgeStatus; backup: string | null }> {
  const now = options.now ?? new Date();
  const configPath = options.configPath ?? antigravityConfigPath({ home: options.home, env: options.env });
  const config = await readConfig(configPath);
  const servers = { ...(config.mcpServers ?? {}) };
  const nextServer = { command: options.command ?? "node", args: [options.bridgePath] };
  const changed = JSON.stringify(servers.threebot) !== JSON.stringify(nextServer);
  if (!changed) return { changed: false, status: await antigravityBridgeStatus(options), backup: null };
  servers.threebot = nextServer;
  const backup = await writeConfig(configPath, { ...config, mcpServers: servers }, now);
  return { changed: true, status: await antigravityBridgeStatus(options), backup };
}

export async function uninstallAntigravityBridge(options: HarnessBridgeOptions): Promise<{ changed: boolean; status: HarnessBridgeStatus; backup: string | null }> {
  const now = options.now ?? new Date();
  const configPath = options.configPath ?? antigravityConfigPath({ home: options.home, env: options.env });
  const config = await readConfig(configPath);
  const servers = { ...(config.mcpServers ?? {}) };
  if (!Object.hasOwn(servers, "threebot")) return { changed: false, status: await antigravityBridgeStatus(options), backup: null };
  delete servers.threebot;
  const backup = await writeConfig(configPath, { ...config, mcpServers: servers }, now);
  return { changed: true, status: await antigravityBridgeStatus(options), backup };
}

/**
 * The mcp_config.json each T3 Antigravity instance reads. T3 sets GEMINI_HOME to a private profile,
 * <t3 state>/providers/antigravity/<instance>/. Newer T3 links its config file to ~/.gemini's; a
 * link is followed, and a missing or empty file gets that same link when ~/.gemini has the file.
 */
export async function t3AntigravityConfigPaths(t3StateDir: string, userHome = homedir(), failed?: string[]): Promise<string[]> {
  const root = path.join(t3StateDir, "providers", "antigravity");
  const instances = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const userConfig = path.join(userHome, ".gemini", "config", "mcp_config.json");
  const paths = new Set<string>();
  for (const instance of instances) {
    if (!instance.isDirectory()) continue;
    const file = path.join(root, instance.name, "config", "mcp_config.json");
    try {
      const info = await fs.lstat(file).catch(() => null);
      if (info?.isSymbolicLink()) {
        paths.add(await fs.realpath(file));
        continue;
      }
      const empty = !info || (info.isFile() && !(await fs.readFile(file, "utf8")).trim());
      // T3 copies instead of linking on Windows, where file symlinks need elevation.
      if (empty && process.platform !== "win32" && existsSync(userConfig)) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        if (info) await fs.unlink(file);
        await fs.symlink(userConfig, file);
        paths.add(await fs.realpath(userConfig));
        continue;
      }
      if (!info || info.isFile()) paths.add(file);
    } catch {
      failed?.push(file);
    }
  }
  return [...paths].sort();
}

/**
 * Puts the bridge in every T3 Antigravity profile. Idempotent; a file it can't parse is left alone.
 * ~/.gemini's own config is only touched when `threebot bridge install` put an entry there that still
 * runs the old TypeScript bridge, so that one moves to the lighter .mjs too.
 */
export async function syncT3AntigravityBridge(options: { t3StateDir: string; bridgePath: string; command: string; userHome?: string; now?: Date }): Promise<{ changed: string[]; failed: string[] }> {
  const changed: string[] = [];
  const failed: string[] = [];
  const paths = await t3AntigravityConfigPaths(options.t3StateDir, options.userHome, failed);
  const userConfig = path.join(options.userHome ?? homedir(), ".gemini", "config", "mcp_config.json");
  const legacy = await readConfig(userConfig).then((config) => {
    const entry = config.mcpServers?.threebot as { args?: unknown } | undefined;
    const first = Array.isArray(entry?.args) ? entry.args[0] : null;
    return typeof first === "string" && first.endsWith("threebot-mcp-bridge.mts");
  }, () => false);
  if (legacy) {
    const real = await fs.realpath(userConfig).catch(() => userConfig);
    if (!paths.includes(real)) paths.push(real);
  }
  for (const configPath of paths) {
    try {
      const result = await installAntigravityBridge({ configPath, bridgePath: options.bridgePath, command: options.command, now: options.now });
      if (result.changed) changed.push(configPath);
    } catch {
      failed.push(configPath);
    }
  }
  return { changed, failed };
}
