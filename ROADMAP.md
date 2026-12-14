# Threebot roadmap

Threebot turns T3 Code threads into personal Bots that run on your machines and subscriptions. This page tracks direction. See the [release notes](https://github.com/swk-tools/threebot/releases) and [threebot.dev/roadmap](https://threebot.dev/roadmap/) for what has shipped.

## Principles

- Build on T3 Code's threads, routines, projects and environments. Features that duplicate T3 Code belong [upstream](https://github.com/pingdotgg/t3code).
- Keep Bots, files, memory and Vault on the owner's machines. Third-party services are opt-in and covered in [PRIVACY.md](PRIVACY.md). A hosted cloud version is outside our plans.
- Ship small changes with tests. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to scope work and coordinate with maintainers and other contributors.

## Where to help

Check the [help wanted](https://github.com/swk-tools/threebot/labels/help%20wanted) and [good first issue](https://github.com/swk-tools/threebot/labels/good%20first%20issue) lists, and read the latest issue comments and open PRs before starting so claimed work is not duplicated. Active and claimed items are listed under **Next and in progress** below.

- [Redesign the model & effort selector](https://github.com/swk-tools/threebot/issues/365) (**help wanted**): we're looking for a contributor with strong UI/UX craft to own the composer picker (and Settings → Models where relevant). Picking a model, effort and Fast should feel calm and quick with several providers or accounts, on phones at 360–390px and with a keyboard on desktop, while keeping per-chat overrides, favorites, sign-in and all 8 languages. Comment on the issue with a sketch or short plan to claim it.
- [Home Screen layout on iPhone](https://github.com/swk-tools/threebot/issues/338): layout and status-bar fixes shipped in v0.1.52, and real-device checks are still welcome. Launch from the Home Screen, check the first screen, open and dismiss the keyboard, and return to the app to confirm whether any screen still clips. Include your Threebot and iOS versions, and leave private conversation content out.

## Next and in progress

- [Projects owner filter](https://github.com/swk-tools/threebot/issues/335): claimed by @Popcornnnnnnnn to filter tasks by who owns the next action (including Unassigned), since a task may belong to a different Bot from the one that created it. A compact read-only Bot Details summary stays for a follow-up.
- [Standalone Hermes gateway client](https://github.com/swk-tools/threebot/pull/316): a GUI for one or more existing `hermes gateway` instances with zero T3 Code, in progress on `feat/hermes-client`. [threebot.dev/hermes](https://threebot.dev/hermes/) has the steps to try it.
- [Hermes imports](https://github.com/swk-tools/threebot/issues/330): complete skill folders ([#350](https://github.com/swk-tools/threebot/pull/350), v0.1.54) and per-Bot skill and memory selection in the preview ([#363](https://github.com/swk-tools/threebot/pull/363), on Nightly) are in, thanks to @cristianbdev. A guided post-import checklist is the next step.
- Custom animated avatar uploads would let people use their own GIF or WebP in Bot details.

## Exploring

- [A sandboxed desktop per Bot](https://github.com/swk-tools/threebot/issues/37) would let you watch a Bot work or take control on this machine or a linked one. For small VPS hosts, the plan includes a choice between one shared VM and one VM per Bot, with vCPU and RAM limits.
- An optional 1Password integration would read logins from a dedicated vault through a service account.

## Recently shipped

- **On Nightly, next in Stable:** backup model failover for Bot turns and routine runs ([#368](https://github.com/swk-tools/threebot/pull/368)), opt-in [external memory](docs/external-memory.md) retain by @warhammered ([#343](https://github.com/swk-tools/threebot/pull/343), for [#242](https://github.com/swk-tools/threebot/issues/242)), per-Bot skill and memory selection in imports ([#363](https://github.com/swk-tools/threebot/pull/363)), and the Android attachment picker fix after Back by @warhammered ([#362](https://github.com/swk-tools/threebot/pull/362), for [#346](https://github.com/swk-tools/threebot/issues/346)).
- **v0.1.54:** [reviewed message drafts](https://github.com/swk-tools/threebot/issues/348) to another Bot, email or SMS, the browser beside chat in a resizable Computer panel, [per-project inherited skill choices](docs/harnesses.md#where-a-skill-comes-from) building on @warhammered's [managed switches](https://github.com/swk-tools/threebot/pull/342) (v0.1.53), and beta Android and iPhone companions.

The [roadmap page](https://threebot.dev/roadmap/) lists every release, generated from [`release-notes/`](release-notes).

## How changes ship

- **Stable** releases bundle tested changes and credit contributors. Since Dec 14, 2026 we cut at most one Stable release a day; urgent security fixes ship right away.
- **Nightly** prereleases are published automatically every 4 hours from `main` whenever new commits have landed, and are pruned after 14 days. Opt in from **Settings → Updates**.
- New releases are published as GitHub Immutable Releases. Every update is checked against its SHA-256 sums; on macOS and Linux, an update that fails to start rolls back automatically.
- Each Stable release adds `release-notes/vX.Y.Z.md`; `node scripts/sync-docs.mts` then updates [threebot.dev/roadmap](https://threebot.dev/roadmap/), the home page's recent releases and the site's version, and CI fails if they drift.
