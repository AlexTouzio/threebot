# Routines

Automate recurring Bot work on top of T3 Code's scheduler — with natural-language schedules, quiet `(pass)` runs, Fallback Model Chains, Zero-Token Gate Scripts, persistent progress notes, and inline editing.

## How Routines Work

Every Threebot routine is a real **T3 Code scheduled task**. A routine can run in one of three places:

- **In the Bot's main chat:** Posts directly in the main conversation and uses the Bot's normal notification settings.
- **In its own dedicated conversation (`freshSession`):** Runs in a separate T3 thread so routine noise never clutters your main chat; the main chat shows a single concise report line (`Completed`, `Passed quietly`, `Failed`, `Needs attention`, or `Running…`) with an **Open** button.
- **In a fresh thread per run (`new_thread`):** Starts a brand-new thread each execution while still reporting back to the owning Bot.

## Natural-Language Schedules

Ask any Bot in chat — for example:

- *"Check my GitHub notifications every weekday at 8:30am and summarize anything blocking a release."*
- *"Every 2 hours during business hours, scan the support queue and alert me only if a P0 ticket arrives."*
- *"Every Sunday night at 9pm, tidy your memory notes."*

The Bot creates the task via `schedule_task` using your timezone from **Settings → Timezone** (defaulting to the server's local timezone). You can also create and manage routines directly in **Bot Details → Routines**.

## Quiet `(pass)` Runs

When a routine runs outside the Bot's main chat and finds nothing worth interrupting you about, it finishes with `(pass)` alone or at the end of its last line:

```text
Nothing new in the inbox since 08:00. (pass)
```

- Threebot records the run as **Passed quietly** (`passed` in routine history).
- **No push notification** and **no in-app alert** are raised.
- Checklist or status lines that merely contain the word — such as `- lint (pass)` — are **not** treated as silent passes, so real status reports always come through normally.

## Fallback Model Chains

Long-running schedules shouldn't break just because one provider hits a rate limit, quota cap, or outage.

- Configure a **Fallback Model Chain** per routine in **Bot Details → Routines → Advanced** with up to **6 models** across up to **3 provider families** (for example: Claude → Codex → Gemini via Antigravity → local Ollama). It works on any T3 Code version: for this machine's routines the Threebot gateway keeps the chain (`.botapp/routine-fallbacks.json`, keyed by task id, removed with the routine) and runs it. Once T3 Code stores chains itself (`capabilities.routineFallbackModels`), the editor saves there instead and the gateway reads the chain from the task.
- When a run fails because its model is **out of usage**, **rate limited**, **overloaded** or its **provider is down**, the gateway moves the run to the next model in the chain: one model per failure, never the model that failed, a model already tried, or an account whose usage window is used up, and never more times than the chain is long. A run that hit its usage limit is resumed with T3's own continuation on the next model, so nothing it already did is repeated; any other capacity failure is sent again only if the run ran no tools (no command, file change or MCP call). A user's stop, a refused permission, a bad request or an unknown error is never retried.
- A routine with no chain uses **Settings → Models → Backup model**, once. Every decision is recorded (`.botapp/model-failover.json`, `GET /api/model-failover?task=<id>`) and shown under the routine's **Advanced** options as **Last failover**, with whether the backup finished the run.

## Backup model for Bots

**Settings → Models → Backup model** is T3 Code's own setting, which T3 applies only to brand-new threads with no model of their own. A Bot lives in one long conversation and Threebot always names its model, so Threebot runs the backup itself:

- When a turn in a Bot's chat fails on capacity (the same rules as above), the gateway continues it on the backup model once and says so in the chat: which model took over, why, whether it finished, and a **Switch back** button. A failover it declined (the backup is the same model or account, also out of usage, or the turn had already run tools) says why too.
- Sending with a model makes T3 keep it, so the Bot stays on the backup until you switch back.
- Before sending, the app also checks T3's usage windows: if the conversation's account is used up and the backup's isn't, the message goes straight to the backup.
- **Consecutive failure recovery:** If a routine accumulates three or more consecutive observed failures (`consecutiveObservedFailures`), **Bot Details → Routines** surfaces a recovery card showing the latest error with quick actions: **Try another model** (updates the model without triggering an immediate run), **View history**, **Open conversation**, and **Run now**.

## Zero-Token Gate Scripts

A **Zero-Token Gate Script** runs a fast local shell command *before* waking up an AI model on timed scheduled runs. If nothing has changed, the run exits early and spends **zero tokens**.

### How the Gate Contract Works

1. Before a timed scheduled run, T3 Code executes your gate script via `/bin/sh -c <script>` (`cmd.exe /d /s /c <script>` on Windows) in the routine's bound thread worktree (falling back to the project root), with a fixed **60-second timeout**.
2. **Proceed (wake the Bot):** Exit `0` when work needs to happen. T3 starts the routine normally; stdout from the gate script is **not** injected into the prompt.
3. **Skip (zero tokens):** Exit with **any non-zero code** when there is nothing new. No model session is started, no tokens are consumed, and T3 reschedules for the next slot.
4. **Timeout or launch error (fails closed):** If the command times out after 60 seconds or cannot spawn, T3 records the error on the routine and reschedules **without** waking the model.
5. **Timed runs only:** Manual **Test** / **Run now** triggers and **webhook** routines bypass the gate script (webhook routines do not expose a gate script field). Requires T3 Code with `scheduledTaskGateScripts` capability.

### Example: Stateless Git Change Check

```sh
test -n "$(git status --porcelain)"
```

### Example: Stateful Release / API Change Gate

T3 does not export a special state-file environment variable — if a gate needs to remember a cursor between runs, store it in a local file inside the Bot or project folder (for example `.bot/gate-release-etag`):

```sh
set -eu
mkdir -p .bot
STATE_FILE=".bot/gate-release-etag"
PREV_ETAG=""
[ -f "$STATE_FILE" ] && PREV_ETAG="$(cat "$STATE_FILE")"

HEADERS="$(curl -fsSI https://api.github.com/repos/swk-tools/threebot/releases/latest)"
NEW_ETAG="$(printf '%s\n' "$HEADERS" | awk -F': ' 'tolower($1)=="etag" {gsub(/\r/,"",$2); print $2}')"

if [ -n "$NEW_ETAG" ] && [ "$NEW_ETAG" = "$PREV_ETAG" ]; then
  # Nothing changed — skip the LLM run completely (zero tokens).
  exit 1
fi

printf '%s\n' "$NEW_ETAG" > "$STATE_FILE"
exit 0
```

Keep gate scripts fast (well under the 60-second limit), read-only toward external systems, and secret-free (never hardcode credentials in the script).

## Progress Notes

Because routines commonly start in fresh sessions (`freshSession`), multi-part workflows keep one compact progress note per routine in the Bot's folder (`.bot/routines/<safe-id>.md`):

- **Bot tools (`bot` MCP server):**
  - `routine_progress_read` — read the current checkpoint at the start of a run.
  - `routine_progress_save` — replace the entire note with the updated position (passing `""` clears it).
- **Guardrails:** Capped at **8 KB** (~2,000 tokens), stripped/rejected if it contains control characters or secrets (passwords, keys, tokens belong in the Vault), and strictly scoped to the owning Bot's folder.
- **Best practice:** Store a cursor/position (*"Triaged issues up to #264; #261 waiting on CI"*), not a full history log — every run's report already stays in chat and routine history.
- **Inspect & clear in the UI:** View or clear a routine's progress note directly in **Bot Details → Routines** (backed by `GET` and `DELETE /api/bots/<slug>/routines/<id>/progress`, with optimistic conflict protection if a run just updated it).

## Inline Editing, Alerts & Run History

- **Inline editing:** In **Bot Details → Routines**, edit a routine's **title**, **instruction prompt**, **schedule**, **model / fallback chain**, and **gate script** in place without deleting and recreating the task.
- **Per-routine alerts:** Own-thread and new-thread routines start with **Finished**, **Failed**, and **Waiting** push alerts turned off by default so enabling routines never causes alert fatigue. Toggle each alert level per routine (`PUT /api/routine-alerts/<taskId>`).
- **Run history:** Threebot keeps up to **200 recent observations** per routine in `threebot.db` (`GET /api/routine-history`), linking directly to the exact run's thread and assistant reply.
- **Manual trigger:** Click **Run now** to test a routine immediately without altering its schedule.

## Worked example

[Schedule a daily GitHub repo digest](github-daily-digest.md) puts these pieces together: a copyable read-only prompt, a routine in its own conversation, `(pass)` on quiet days, a progress note, and an optional gate script.
