# Threebot roadmap

Threebot turns T3 Code threads into personal Bots that run on your machines and subscriptions. This page tracks direction. See the [release notes](https://github.com/swk-tools/threebot/releases) and [threebot.dev/roadmap](https://threebot.dev/roadmap/) for what has shipped.

## Principles

- Build on T3 Code's threads, routines, projects and environments. Features that duplicate T3 Code belong [upstream](https://github.com/pingdotgg/t3code).
- Keep Bots, files, memory and Vault on the owner's machines. Third-party services are opt-in and covered in [PRIVACY.md](PRIVACY.md). A hosted cloud version is outside our plans.
- Ship small changes with tests. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to scope work and coordinate with maintainers and other contributors.

## Where to help

Check the [help wanted](https://github.com/swk-tools/threebot/labels/help%20wanted) and [good first issue](https://github.com/swk-tools/threebot/labels/good%20first%20issue) lists, and read the latest issue comments and open PRs before starting so claimed work is not duplicated. Active and claimed items are listed under **Next and in progress** below.

- [Home Screen layout on iPhone](https://github.com/swk-tools/threebot/issues/338): layout and status-bar fixes shipped in v0.1.52 and safe-area hardening landed in v0.1.56, and real-device checks are still welcome. Launch from the Home Screen, check the first screen, open and dismiss the keyboard, and return to the app to confirm whether any screen still clips. Include your Threebot and iOS versions, and leave private conversation content out.

## Next and in progress

- [Projects owner filter](https://github.com/swk-tools/threebot/issues/335): the filter shipped in [#370](https://github.com/swk-tools/threebot/pull/370) (v0.1.56), so the Projects (beta) to-do panel narrows open and recently completed tasks by who owns the next action, including Unassigned. A compact read-only Bot Details summary is the remaining follow-up, assigned to @Popcornnnnnnnn.
- [Standalone Hermes gateway client](https://github.com/swk-tools/threebot/pull/316): a GUI for one or more existing `hermes gateway` instances with zero T3 Code, in progress on `feat/hermes-client`. [threebot.dev/hermes](https://threebot.dev/hermes/) has the steps to try it.
- [Hermes imports](https://github.com/swk-tools/threebot/issues/330): complete skill folders ([#350](https://github.com/swk-tools/threebot/pull/350), v0.1.54) and per-Bot skill and memory selection in the preview ([#363](https://github.com/swk-tools/threebot/pull/363), v0.1.56) are in, thanks to @cristianbdev. A guided post-import checklist is the next step.
- [Custom animated avatar uploads](https://github.com/swk-tools/threebot/issues/380): accepted proposal from @warhammered to let people use their own GIF or WebP in Bot details.

## Exploring

- [A sandboxed desktop per Bot](https://github.com/swk-tools/threebot/issues/37) would let you watch a Bot work or take control on this machine or a linked one. For small VPS hosts, the plan includes a choice between one shared VM and one VM per Bot, with vCPU and RAM limits.
- An optional 1Password integration would read logins from a dedicated vault through a service account.

## Recently shipped (v0.1.50 to v0.1.56)

- **v0.1.56:** redesigned model and effort selector ([#373](https://github.com/swk-tools/threebot/pull/373), closing [#365](https://github.com/swk-tools/threebot/issues/365)), backup model failover for Bot turns and routine runs ([#368](https://github.com/swk-tools/threebot/pull/368)), opt-in [external memory](docs/external-memory.md) retain by @warhammered ([#343](https://github.com/swk-tools/threebot/pull/343)), per-Bot skill and memory import selection by @cristianbdev ([#363](https://github.com/swk-tools/threebot/pull/363)), Projects (beta) owner filter by @Popcornnnnnnnn ([#370](https://github.com/swk-tools/threebot/pull/370)), Windows update rollback ([#377](https://github.com/swk-tools/threebot/pull/377)) and VPS-ready Linux setup ([#378](https://github.com/swk-tools/threebot/pull/378)), offline shipped-issue notifications ([#375](https://github.com/swk-tools/threebot/pull/375)), auto-update on by default with a stale-version nudge ([#374](https://github.com/swk-tools/threebot/pull/374)), iOS/Android safe-area hardening ([#371](https://github.com/swk-tools/threebot/pull/371)), ~93 KiB core bundle diet ([#361](https://github.com/swk-tools/threebot/pull/361), [#376](https://github.com/swk-tools/threebot/pull/376)), quieter Windows background checks ([#383](https://github.com/swk-tools/threebot/pull/383), reported by @closedesign in [#381](https://github.com/swk-tools/threebot/issues/381)), and Quick Tunnel, Android back-picker and Antigravity bridge fixes by @warhammered ([#360](https://github.com/swk-tools/threebot/pull/360), [#362](https://github.com/swk-tools/threebot/pull/362), [#382](https://github.com/swk-tools/threebot/pull/382)).
- **v0.1.55:** Windows installs ship all 16 guides for offline help, and both Windows downloads leave out development tools a Bot never runs.
- **v0.1.54:** [reviewed message drafts](https://github.com/swk-tools/threebot/issues/348) to another Bot, email or SMS, the browser beside chat in a resizable Computer panel, [per-project inherited skill choices](docs/harnesses.md#where-a-skill-comes-from) for each Bot ([#356](https://github.com/swk-tools/threebot/pull/356)) building on @warhammered's [managed switches](https://github.com/swk-tools/threebot/pull/342) (v0.1.53), complete skill folders on import by @cristianbdev ([#350](https://github.com/swk-tools/threebot/pull/350)), an account picker that shows sign-in status and remaining quota, and beta Android and iPhone companions.
- **v0.1.53:** Details → Skills shows where each skill comes from and lets you switch off Threebot's managed copies for one Bot, thanks to @warhammered ([#342](https://github.com/swk-tools/threebot/pull/342)). A failed app sign-in can be retried in the same sheet, on the phone.
- **v0.1.52:** imports spend the file budget on the Bots you select and report what each skipped, thanks to @cristianbdev ([#341](https://github.com/swk-tools/threebot/pull/341)); reopening + refreshes an Android attachment picker that closed without reporting a selection or cancellation, following @Stryxin's suggestion; iPhone Home Screen headers keep the status bar clear; and @warhammered stopped Codex project instructions from being cut off and kept the Antigravity bridge working after a Homebrew upgrade.
- **v0.1.51:** Work shows one badge for what needs you, Details opens from the conversation title, Settings is searchable across four categories, and a voice chat starts from the microphone.
- **v0.1.50:** unconfirmed messages can be retried or discarded after a connection drops, Chat and Library uploads show progress with retry and cancel, Usage compares Bots, sources, models and labs over 7 or 30 days, and Projects, Rooms, Work and first-run setup speak all eight app languages.

The [roadmap page](https://threebot.dev/roadmap/) lists every release, generated from [`release-notes/`](release-notes).

## How changes ship

- **Stable** releases bundle tested changes and credit contributors. Since Dec 14, 2026 we cut at most one Stable release a day; urgent security fixes ship right away.
- **Nightly** prereleases are published automatically every 4 hours from `main` whenever new commits have landed, and are pruned after 14 days. Opt in from **Settings → Updates**.
- New releases are published as GitHub Immutable Releases. Every update is checked against its SHA-256 sums; on macOS and Linux, an update that fails to start rolls back automatically.
- Each Stable release adds `release-notes/vX.Y.Z.md`; `node scripts/sync-docs.mts` then updates [threebot.dev/roadmap](https://threebot.dev/roadmap/), the home page's recent releases and the site's version, and CI fails if they drift.
