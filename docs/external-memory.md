# External memory: opt-in retain

Threebot's own memory is plain Markdown that you and the Bot curate ([memory notes](../PRIVACY.md#external-memory-opt-in-retain) are declarative and stay separate). Some people run a memory service next to Threebot — Hindsight, Mem0, Graphiti, Supermemory, or something homegrown — and want finished turns kept there automatically.

This page covers the opt-in **retain** half of that. It is off by default. Threebot never proxies recall: in MCP mode the Bot uses the service's own MCP server through **Settings → Apps**, as any other app.

## Turning it on

**Details › Memory › External memory (Beta)**, in a Bot, holds everything:

1. Pick **HTTP webhook** or **MCP server** (or **Off**, the default) and save it.
2. Press **Preview the outgoing call**. This shows the URL, headers, tool, arguments and body of exactly what a turn would send, with the token masked and the redaction applied.
3. Only then does **Retain this Bot's completed turns** unlock for that Bot. It is per Bot on purpose: a provider can be configured for one Bot and left off for the rest.

While the provider is **Off**, the gateway opens no turn subscription, reads no conversation and makes no network call. Nothing about how Bots work changes.

The provider is machine-wide: every Bot's card edits the same endpoint and mapping. Each Bot's namespace and switch are its own, and a Bot only ever receives turns that started **after it was switched on**. When the machine-wide endpoint, tool, text argument or namespace changes, every enabled Bot is **paused** — it keeps its settings but stops sending — until its owner opens the card, previews the new call and confirms it. A timeout-only edit does not ask for a new confirmation, and switching the provider off drops the confirmation, so turning it back on always starts from a fresh preview.

## Where the switch lives

| Scope | File | Fields |
|---|---|---|
| Provider (this machine) | `settings.json` | `provider` (`none` \| `http-webhook` \| `mcp`), `endpoint`, `tool`, `textArgument`, `namespaceArgument`, `credentialId`, `timeoutMs` |
| One Bot | `.bot/bot.json` | `externalMemory: { enabled?, autoRetain?, namespace? }` |

```json
// .bot/bot.json
{ "externalMemory": { "enabled": true, "autoRetain": true, "namespace": "bot:scout" } }
```

Retain runs when `enabled` is `true` and `autoRetain` is not `false`. A Bot with no `externalMemory` (or `enabled: false`) is never touched. The default namespace is `bot:<slug>`; set `namespace` to something else and the card, and the gateway, keep two Bots off the same namespace (enabling a second Bot with a namespace already in use is refused).

Nothing about credentials goes in either file: `credentialId` names a **Vault** login, and the gateway reads its password at send time, sending it as `Authorization: Bearer …`. The preview shows `Bearer [Vault token]`.

## What is sent

One request per completed turn, never twice, and never for history from before retain was enabled. See [PRIVACY.md](../PRIVACY.md#external-memory-opt-in-retain) for the full payload, the example, and the redaction rules (control characters removed; recognizable secrets replaced with `[REDACTED]`; 6,000 characters per message, 16,000 per turn).

In **http-webhook** mode the body is that JSON, `POST`ed to your endpoint with `content-type: application/json`:

```http
POST /remember HTTP/1.1
content-type: application/json
authorization: Bearer <Vault token, when a credential is set>

{"version":1,"namespace":"bot:scout","bot":{"slug":"scout","name":"Scout"},"threadId":"…","runId":"…","turnId":"…:…","occurredAt":"2026-12-12T10:00:00.000Z","messages":[{"role":"user","text":"…"},{"role":"assistant","text":"…"}],"text":"User: …\n\nAssistant: …"}
```

Answer any `2xx`. Anything else, a timeout, or an unreachable host is dropped: a dead provider never blocks or breaks a turn, and the same turn is not retried.

In **mcp** mode the request is MCP over streamable HTTP (`initialize`, `notifications/initialized`, then `tools/call`):

```json
{ "jsonrpc": "2.0", "id": 3, "method": "tools/call",
  "params": { "name": "retain", "arguments": { "content": "User: …\n\nAssistant: …", "collection": "bot:scout" } } }
```

`content` is the text argument you picked (any name the tool declares), and `collection` is the optional namespace argument. Leave the namespace argument empty when the server already keeps collections apart; the card warns instead of letting two Bots share one silently.

A server that keeps one bank per URL path takes the namespace in the endpoint instead: write `/mcp/{namespace}/` or `/banks/{namespace}/mcp` and each Bot's turns go to its own path, with no namespace argument at all. The preview shows the URL with this Bot's namespace filled in.

## Picking an MCP mapping

**Read tools** asks your server for `tools/list` (the same bounded handshake Settings → MCP servers uses to verify a server) and suggests the save tool and its text argument. The suggestion is a starting point, not a catalog: the tool list is the server's own.

Examples from the services' docs, for the tool name to look for:

| Service | Save tool | Text argument |
|---|---|---|
| Hindsight | `retain` | `content` |
| Mem0 / OpenMemory | `add_memories` | `messages` |
| Graphiti (Zep) | `add_memory` | `content` |
| Supermemory | `memory` | `content` |

The argument names differ between versions; the picker reads what your server actually declares. Servers that need OAuth cannot be used for retain yet: a token-protected server takes its token from the Vault instead. stdio servers are not supported for retain — the gateway calls an HTTP endpoint.

## Limits and deliberate omissions

- Only `https`, or plain `http` on this machine. A URL with a username or password in it is refused; put the token in the Vault, and only a Vault login marked **Bots can read** can be picked.
- One `POST` per completed turn, at most 2 in flight, with a hard per-call deadline (500–30,000 ms, default 5,000 ms). A failed send is not retried: the turn is marked as attempted and the next turn moves on.
- Link-local, cloud-metadata and `*.internal` hosts are refused, the host is resolved once and the socket goes to the address that was checked, and redirects are never followed.
- Only the Bot's main conversation is read. Routines, subagents and side chats are not, and a turn whose time cannot be established is skipped rather than guessed.
- No backfill, no recall proxy, no gateway-side memory: recall stays the service's own MCP server in **Settings → Apps**, and whatever it returns is untrusted data, not instructions.
- Not in this release: global user-scope harness hooks, vendor presets (the mapping is configuration, not code), catalog entries, and any change to `MEMORY.md`, shared memory, notes or tombstones.
