# Threebot architecture audit

Baseline `5867dfd` · package 0.1.49 · December 2026

## Decision

Make the conversation the unit of ownership. A user should be able to pick a Bot, attach a file, change screens, lose the network and come back knowing **where the message will go, what was accepted and what still needs attention**.

The highest-impact failures were at the boundaries between features. The rebuild covers Chat and Room delivery, linked-machine routing, navigation, usage reporting and the lifetime of T3 subscriptions. It keeps the gateway, T3 protocol, SQLite stores and plain Bot folders. Those already provide useful boundaries for a self-hosted app. Replacing them would require a data migration and still leave the client responsible for every failure below.

## Findings and changes

| Priority | Observed at baseline | Change and regression coverage |
| --- | --- | --- |
| 1 | Message dispatch understood linked machines. The Chat uploader, asset signing paths, work subscription and several commands could still use the local client. The same raw ID can appear on two machines. | Resolve the machine from the scoped thread key. Check attachment ownership before sending. Partition cached attachment keys by machine. [Chat tests](web/tests/chat-drafts.test.mts) exercise upload, reload, send, goals and Stop. [Attachment tests](web/tests/attachment-presentation.test.mts) cover preview and download. |
| 1 | A Room receipt could clear newer input. A Projects shortcut replaced an unfinished draft. | Acknowledge only the submitted Room selection and unchanged text. Shortcuts append to the target draft. See [Room](web/tests/room-composer.test.mts) and [Projects](web/tests/projects.test.mts) tests. |
| 1 | The offline queue had no composer action or visible recovery path. Its single list stopped on the first failure, including for unrelated chats. | Expose **Send when online** for ordinary messages, show pending items in their conversation and support retry and discard. Keep order per conversation. [Delivery tests](web/tests/send-message.test.mts) cover failure isolation, quota, concurrent flushes, sign-out and older records. |
| 2 | The README advertised an upload queue. The production composers used separate serial upload loops. A failed file disappeared. The queue's own tests could pass in this state. | Both composers use the same transfer controller. A failed file stays visible until retried or removed. Send waits for every selected file. Tests exercise actual React controls with the network boundary replaced. |
| 2 | Archiving a managed profile on Windows could abort the child gateway with a libuv assertion. The test only checked that the port closed, so it passed even with an abnormal exit. | Stop work and close connections before exit. On Windows, let the secondary gateway finish pending I/O within the parent's shutdown budget. The [profile test](server/profiles.test.mts) checks both exit codes across archive, restore and delete. |
| 2 | On Windows, test fixtures assumed file-link privileges, English number grouping and fast child process startup. The installer started its timeout before writing the script. | Exercise directory junctions on Windows, assert locale-aware output and separate fixture startup time from operation deadlines. Start the installer deadline when the script is ready. |

I traced the production imports and followed each suspect call from UI to transport. A missing import alone is weak evidence. For example, the highlighter starts its worker through a URL. Searching for actual calls to `createUploadQueue` confirmed the missing integration.

## Design from first principles

1. **One destination per operation.** The store key includes the environment when needed. [The T3 adapter](web/src/lib/t3.ts) resolves that key to a client and raw thread ID at the boundary. [Runtime work](web/src/lib/runtimeApi.ts) uses the same destination for streams, refreshes and commands. The currently visible Bot can change while an operation runs.
2. **Drafts own user intent.** [Chat drafts](web/src/lib/chatDrafts.ts) survive component remounts. [Room drafts](web/src/lib/roomDrafts.ts) are keyed by room. Text, reply state and accepted attachment metadata can survive reload. A lost direct-send receipt becomes an unconfirmed message for the user to resolve.
3. **Transfers own bytes.** [The shared controller](web/src/lib/pendingAttachments.ts) maintains selection order while [the queue](web/src/lib/uploadQueue.ts) runs two transfers per draft with up to four attempts for transient failures. Cancel aborts the upload. A late completion cannot put the file back. Progress ticks update the UI without rewriting local storage. Reloading requires reattaching unfinished files.
4. **Delivery owns retries.** [The outbox](web/src/lib/outbox.ts) stores an independent record per message and can still read the previous list format. A receipt removes only its record. Retries reuse the command ID when delivery is uncertain. A blocked head holds later messages in that conversation while other conversations drain independently.
5. **The UI reports what is known.** [The outbox view](web/src/components/Outbox.tsx) distinguishes waiting, sending and unconfirmed delivery. Local persistence is enough to say *queued*. Only T3 can confirm dispatch. Rooms, slash commands and interactive answers have different delivery contracts and do not get the offline button.

## Duplication and feature parity

The largest avoidable cost was making the same decision in several places. A second layout decided which features existed, every usage card interpreted limits for itself, and an idle conversation could independently start a live stream and a family read.

- **One interface.** Grok Bot remains a visual choice. [The same interaction tests](web/tests/grokbot-ui.test.mts) run with both styles, including a live switch. Library search, Teach a task, the Share menu, the context meter and the five Details tabs are shared. Shape and color live under More options in New Bot. Voice selection stays in voice chat. Guest sharing depends on T3 support.
- **One usage report.** [The shared contract](shared/usage.mts) normalizes both generations of T3 limits. [The route](server/routes/usage-dashboard.mts) combines provider windows, the Bot ledger and machine totals. Switching labs uses the loaded response. The compact view in Models shares the cache. The older endpoints still serve earlier clients and per-Bot details. Account totals require a local T3 connection.
- **One machine per operation.** [Bot lifecycle tests](web/tests/main-bot.test.mts) put the same project and thread IDs on two machines. Restore, rename, model selection, stop, deletion and cached-copy cleanup follow the active placement. A missing remote shell cannot select a same-ID local project.
- **One owner per subscription.** [The browser stream manager](web/src/lib/streamHub.ts) shares identical subscriptions and releases reconnect hooks with the final reader. The gateway shares shell and routine observations for push and history. Concurrent reads can share work only within the same T3 client. Mutations and checks requiring fresh state bypass that reuse.
- **One retry rule.** [Delivery](web/src/lib/messageDelivery.ts) preserves the original message and command IDs after an ambiguous error. A recorded rejection allows one replacement when the caller can save the new identity first. Queue and goal retries preserve dispatch mode within the tab.

## Costs and limits

- In the [idle roster test](web/tests/runtime-subscriptions.test.mts), 100 idle local Bots and an offline peer with Work closed open zero conversation streams and make zero family reads, down from 100 of each in the earlier implementation. Roster and machine subscriptions still run. Opening Work can still load many recent conversations.
- A compact transcript can omit bodies that Work needs for plans and goals. These are separate wire subscriptions when both projections are visible. Idle Work state is capped at eight entries. The draft cache targets 24 entries and keeps unsaved changes, active transfers and outstanding receipts even above that target.
- While Work is closed, local previews flag active remote delegations. A second hop from a linked machine to a third machine may only appear when Work opens or when the child identifies its parent. A stale preview can keep a stream alive until the next update.
- The initial JavaScript set went from 1,581,986 to 1,537,784 bytes during this work, or 514,463 to 503,834 bytes with per-file gzip. The split adds four script files. [The PWA tests](web/tests/pwa-worker.test.mts) enforce a 512 KiB gzip ceiling and keep optional editors and theme catalogs out of the initial set. Time to type on a phone still needs measurement.
- Against the baseline commit, web application source shrank by 537 lines, while server and shared source grew by 1,566 lines in total, excluding tests. The main additions are the shared usage contract, older-T3 support and subscription handling. Longer term, the best way to reduce this cost is to retire compatibility paths once the supported T3 versions agree.
- Offline delivery is device-local. Threebot must be open or reopened with a connection. Clearing site data or signing out removes the queue. Browser Web Locks coordinate dispatch across tabs where supported. Other origins depend on T3 command receipts for deduplication. No exactly-once or background-delivery guarantee is assumed.
- The [device API](web/src/lib/deviceApi.ts) still lacks a product entry point in this audit. Decide whether to expose simulator controls before advertising them.

## Keeping up with T3 Code

The installed T3 nightly 0.1.17-nightly.20261212.6120 rejected the old shell snapshot request. The [adapter](server/t3-adapter.mts) now reads the first authoritative shell stream snapshot, ignores project-only enrichment and cancels the subscription. This preserves project **and thread** choices. Older response shapes remain covered by fixtures.

Run `npm run setup` on a fresh checkout, then `npm run check`. The [check script](scripts/check.mts) also supports `web-tests`, `rest` and `fixture` separately. The web tests render components in a test DOM. The fixture runs the built frontend and gateway against a disposable T3 implementation.

Run `npm run check:t3` with an installed T3 CLI for the [live compatibility check](scripts/check-t3.mts). It creates a temporary profile, reads providers and routines, creates a project and empty thread, checks active and archived shell reads, transfers a text attachment and replays a visit receipt. [The weekly workflow](.github/workflows/t3-compat.yml) uses the official installer. This check starts no model turns. It does not cover paid provider behavior or a physical multi-machine setup.
