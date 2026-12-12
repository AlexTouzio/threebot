# Harnesses

Threebot runs each Bot as a T3 thread, so the provider decides how tools reach the model. Codex and
Claude Code read a project MCP file directly. Pi reads one too. Antigravity needs one host-level
stdio bridge because its ACP session only gets T3's own `t3-code` server.

This page documents the difference and the supported setup. It does not require a T3 change: T3
already loads its Antigravity profile's MCP config, and the bridge is a Threebot script.

## Matrix

When T3 Code supports project-scoped MCP settings (`projectSettingsOverrides[projectId].mcpServers`, managed via `server/bot-mcp-t3.mts`), Threebot registers `bot` and `executor` directly in T3 Code's settings — keeping `Authorization` headers in T3's secret store and avoiding dotfile clutter across local and linked machines. On older T3 Code versions, Threebot falls back to project dotfiles automatically.

| Harness | How it loads Threebot tools | Setup |
|---|---|---|
| Codex | T3 project MCP settings (fallback: `.codex/config.toml`) | Automatic, managed by the gateway |
| Claude Code | T3 project MCP settings (fallback: `.mcp.json` + `.claude/settings.json`) | Automatic, managed by the gateway |
| Grok Build / OpenCode / ACP | T3 project MCP settings | Automatic, managed by the gateway |
| Pi | `.pi/mcp.json` (project), after project trust | Automatic, written by the gateway |
| Antigravity | T3's Antigravity profile `mcp_config.json` (host), through the stdio bridge | Automatic, written by the gateway |

All harnesses receive the `bot` server — Vault (`vault_*`), Memory (`memory_search`), Routine Progress (`routine_progress_*`), Local Docs (`threebot_docs`), and Projects (`projects_*` when enabled) — plus `executor` when configured. Memory editing itself needs no MCP tools: the Bot edits its Markdown files, and the snapshot in `AGENTS.md` works in every harness.

Global provider files (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.codex/config.toml`) are not mutated by default; see [SANDBOX.md](SANDBOX.md) for workspace-scoped defaults and `THREEBOT_ALLOW_GLOBAL_CONFIG=1`.

## Skills: what Threebot controls, and what it does not

Skills belong to the harnesses, and each harness reads its own folders. Threebot's part is the Bot's
workspace and the machine-wide shared library; your user-level harness folders are the harness's own
territory, and Threebot does not isolate a Bot from them.

| Scope | Where it lives | Who controls it |
|---|---|---|
| This Bot's skills | `.bot/skills/<slug>/` in the Bot's workspace, projected as real copies into `.agents/skills/` and `.claude/skills/` | Threebot (Details › Skills) |
| Shared library | `.botapp/skills/<slug>/` beside the app settings, turned on per Bot by slug | Threebot (Details › Skills, Settings › Skills) |
| Loose workspace skills | A harness folder in the workspace Threebot did not project (`unmanaged`) | Left alone; `Make available across harnesses` copies one into `.bot/skills/` |
| Global harness skills | Your user-level folders (for example `~/.claude/skills`, `~/.codex/skills`, `~/.pi/agent/skills`) | The harness itself — **not** Threebot |

A global skill in your user-level folders may therefore also be available to every Bot that harness
serves, even if it never appears in the Bot's workspace. Details › Skills says this plainly
("Global harness skills may also be available to this Bot…") rather than claiming per-Bot isolation
it cannot enforce. When a provider reports a skill's scope, Threebot only separates workspace skills
from verified globals when the provider's snapshot for that workspace says so; anything else stays
an unknown-origin provider report, and the globe marker is reserved for verified globals.

### What a new session loads

Details › Skills lists every skill a new session for this Bot loads, with the folder each one came
from: the Bot's own `.bot/skills/`, the shared library, the project (an adopted Bot's own harness
folders), your user-level harness folders, a harness plugin, or the skills that harness ships with.
The first source of a name wins, and a copy another one replaces is reported rather than hidden.

The copies Threebot projects are enforced: turning one off for a Bot removes its copies from that
Bot's harness folders, so the harness cannot load it there, and nothing outside that Bot's folder
changes. Skills in your user-level folders, plugins and harness installs are loaded by the harness for
every Bot it serves, so Details › Skills labels them **suggested only** and offers no switch that would
claim otherwise.

The shared library is validated exactly like a Bot's own canonical folder (no links, size and depth
limits, valid slugs). A Bot's own `.bot/skills/<slug>/` always wins over a shared copy of the same
slug. If the exact skill folder in a harness folder is a symbolic link, Threebot can replace just
that link with its managed copy (Details › Skills → `Replace symlink`, with a confirmation naming
the path); parent-folder links and Git-tracked paths are never touched, and the link's target is
not changed.

## Pi

For every Bot the gateway writes `.pi/mcp.json` next to `.mcp.json` and `.codex/config.toml`:

```json
{
  "mcpServers": {
    "bot": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:3780/mcp/bot",
      "headers": { "Authorization": "Bearer <per-Bot token>" },
      "description": "Threebot Vault and Projects tools."
    }
  }
}
```

Pi reads project MCP files only after the project is trusted. A Bot folder under a trusted parent
(as in the default `~/.threebot/bots` layout) is enough. If `/mcp` shows the `bot` server as
disabled or the project as untrusted, trust the Bot folder in Pi or its parent, then start a new
thread.

Tools appear as `mcp__bot__*` (Pi may abbreviate them to `mcp_bot_*` in the transcript). The
gateway still checks the per-Bot bearer.

## Antigravity

Antigravity's ACP `session/new` only receives T3's `t3-code` server, and Antigravity has no
per-project MCP file. It loads only `$GEMINI_HOME/config/mcp_config.json`, and T3 sets
`GEMINI_HOME` to a private profile per Antigravity instance:
`~/.t3/userdata/providers/antigravity/<instance>/` (set `T3_STATE_DIR` if T3's state lives
elsewhere). Newer T3 links that profile's `mcp_config.json` to `~/.gemini/config/mcp_config.json`.

The gateway keeps a `threebot` bridge entry in each profile's file whenever it writes a Bot's MCP
config, so Antigravity Bots get `bot` and `executor` with no setup. A linked file is written through
the link. A missing or empty file is linked to `~/.gemini`'s when that file exists, as T3 does. The
entry holds no token, and Bot deletion needs no cleanup: the deleted Bot's `.mcp.json` goes with
its folder, so the bridge has nothing to serve there.

For a standalone Antigravity outside T3, install the bridge in `~/.gemini` by hand:

```bash
threebot bridge install
threebot bridge status     # config path, bridge path, installed?
threebot bridge uninstall  # removes only the Threebot entry
```

`install` merges the `threebot` entry into any existing MCP servers, keeps a timestamped backup and
writes the file atomically. Use `GEMINI_HOME` when Antigravity uses a non-default home. The manual
equivalent is:

```json
{
  "mcpServers": {
    "threebot": {
      "command": "node",
      "args": ["/absolute/path/to/threebot/server/threebot-mcp-bridge.mts"]
    }
  }
}
```

New Antigravity threads load it. The bridge:

- reads the Bot's `.mcp.json` from the session's working directory;
- only accepts a directory that also has `.bot/bot.json`, so a normal T3 project does not expose
  its own MCP servers through this bridge;
- exposes each server as `server__tool`, for example `bot__vault_list` or
  `executor__search`;
- forwards the request with that Bot's own bearer and never prints the token.

The bridge is a stdio MCP server, so it is launched by Antigravity itself. It needs Node 22.18 or
newer, the same requirement as the rest of Threebot.

## Security

- The bridge reads the token from the Bot's `.mcp.json`; it never accepts a token from the model.
- A project without `.bot/bot.json` gets an empty tool list, even if it has an `.mcp.json`.
- The Vault checks stay in the gateway. The bridge is transport, not a second implementation.
- The Antigravity file is global to that T3 instance. The entry is a command line, not a per-Bot
  secret. Treat it like any other local MCP configuration.

## Troubleshooting

Run the bridge directly from a Bot folder to see the protocol:

```bash
cd ~/.threebot/bots/<slug>
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"1"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | node /absolute/path/to/threebot/server/threebot-mcp-bridge.mts
```

It should print one JSON line listing tools such as `bot__vault_list`. If it prints an empty
`tools` list, check that the working directory has both `.mcp.json` and `.bot/bot.json`.

For Pi, `pi mcp list` shows the project server and its tool count. For Antigravity, the host log
under `<profile>/antigravity-acp/log/` shows the MCP servers it preloaded; the tool cache under
`<profile>/antigravity-acp/mcp/threebot/` lists the bridge's tools after a successful load.
