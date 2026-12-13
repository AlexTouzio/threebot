# Threebot roadmap

Threebot turns T3 Code threads into personal Bots that run on your machines and subscriptions. This page tracks direction. See the [release notes](https://github.com/swk-tools/threebot/releases) for what has shipped.

## Principles

- Build on T3 Code's threads, routines, projects and environments. Features that duplicate T3 Code belong [upstream](https://github.com/pingdotgg/t3code).
- Keep Bots, files, memory and Vault on the owner's machines. Third-party services are opt-in and covered in [PRIVACY.md](PRIVACY.md). A hosted cloud version is outside our plans.
- Ship small changes with tests. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to scope work and coordinate with maintainers and other contributors.

## Where to help

Check the [help wanted](https://github.com/swk-tools/threebot/labels/help%20wanted) and [good first issue](https://github.com/swk-tools/threebot/labels/good%20first%20issue) lists, and read the latest issue comments and open PRs before starting so claimed work is not duplicated. Active and claimed items are listed under **Next and in progress** below.

Real-device verification on v0.1.52 or newer is especially helpful right now:

- [Home Screen layout on iPhone](https://github.com/swk-tools/threebot/issues/338): layout and status-bar fixes shipped in v0.1.52. Launch from the Home Screen, check the first screen, open and dismiss the keyboard, and return to the app to confirm whether any screen still clips.
- [Attachment picker dismissal on Android](https://github.com/swk-tools/threebot/issues/346): the retry fix shipped in v0.1.52. In installed Android Chrome, try **Choose File** → Back → **Choose File** and the same sequence with **Photo or Video** to check whether the picker reopens without restarting.

Include your Threebot and OS versions and whether the same steps work in a regular browser tab. Leave private conversation content out.

## Next and in progress

- [Projects owner filter](https://github.com/swk-tools/threebot/issues/335): claimed by @Popcornnnnnnnn to filter tasks by who owns the next action (including Unassigned), since a task may belong to a different Bot from the one that created it. A compact read-only Bot Details summary stays for a follow-up.
- [Hermes imports](https://github.com/swk-tools/threebot/issues/330): complete skill folders merged in [#350](https://github.com/swk-tools/threebot/pull/350) (@cristianbdev). Per-skill and per-memory selection in preview is @cristianbdev's next step.
- [Per-Bot skills](https://github.com/swk-tools/threebot/issues/321) build on @warhammered’s [Managed switches](https://github.com/swk-tools/threebot/pull/342). [#356](https://github.com/swk-tools/threebot/pull/356) adds [per-project choices](docs/harnesses.md#where-a-skill-comes-from) for supported inherited skills in new Claude and Codex sessions. We’ll extend these controls as other runtimes support them.
- [External memory](https://github.com/swk-tools/threebot/issues/242): [#343](https://github.com/swk-tools/threebot/pull/343) is the open lead PR by @warhammered, with review, live Hindsight testing and a dedupe fix from @cristianbdev, for opt-in saving of completed turns with a preview and separate opt-in per Bot.
- [Reviewed message drafts](https://github.com/swk-tools/threebot/issues/348) can go to a Bot’s main conversation, email or SMS. If you need a specific side conversation, share an example so we can design the recipient picker around it. Thanks to @juavazmor for the editable draft and revision checks in the prototype.
- Custom animated avatar uploads would let people use their own GIF or WebP in Bot details.

## Exploring

- [A sandboxed desktop per Bot](https://github.com/swk-tools/threebot/issues/37) would let you watch a Bot work or take control on this machine or a linked one.
- An optional 1Password integration would read logins from a dedicated vault through a service account.

## How changes ship

Stable releases bundle tested changes and credit contributors. Opt-in Nightly builds are available from **Settings → Updates**. Security fixes ship right away.
