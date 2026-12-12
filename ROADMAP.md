# Threebot roadmap

Threebot turns T3 Code threads into personal Bots that run on your machines and subscriptions. This page tracks direction. See the [release notes](https://github.com/swk-tools/threebot/releases) for what has shipped.

## Principles

- Build on T3 Code's threads, routines, projects and environments. Features that duplicate T3 Code belong [upstream](https://github.com/pingdotgg/t3code).
- Keep Bots, files, memory and Vault on the owner's machines. Third-party services are opt-in and covered in [PRIVACY.md](PRIVACY.md). A hosted cloud version is outside our plans.
- Ship small changes with tests. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to coordinate with other contributors.

## Where to help

Check the [help wanted](https://github.com/swk-tools/threebot/labels/help%20wanted) and [good first issue](https://github.com/swk-tools/threebot/labels/good%20first%20issue) lists and read the latest issue comments before starting. The [Projects owner filter](https://github.com/swk-tools/threebot/issues/335) is a first step toward a per-Bot overview. A task may belong to a different Bot from the one that created it.

Device reports help too. Try [Home Screen layout on iPhone](https://github.com/swk-tools/threebot/issues/338) or [attachment picker dismissal on Android](https://github.com/swk-tools/threebot/issues/346). Include the app and OS versions and whether the same steps work in a browser tab. Leave private conversation content out.

## Next and in progress

- [Hermes imports](https://github.com/swk-tools/threebot/issues/330) are moving from selection limits and clear results to complete skill folders and finer control over what gets imported.
- [Per-Bot skills](https://github.com/swk-tools/threebot/issues/321) build on [shared skill sync](docs/harnesses.md). Show where each skill comes from and only offer switches the Bot can enforce.
- [External memory](https://github.com/swk-tools/threebot/issues/242) starts with optional saving of completed turns, with a preview and separate opt-in for each Bot.
- [Provider sign-in](https://github.com/swk-tools/threebot/issues/347) needs to follow T3 Code's current setup flow and keep older installations working.
- Custom animated avatar uploads would let people use their own GIF or WebP in Bot details.

## Exploring

- [Review a message before another Bot receives it](https://github.com/swk-tools/threebot/issues/348).
- [A sandboxed desktop per Bot](https://github.com/swk-tools/threebot/issues/37) would let you watch a Bot work or take control on this machine or a linked one.
- An optional 1Password integration would read logins from a dedicated vault through a service account.

## How changes ship

Stable releases bundle tested changes and credit contributors. Opt-in Nightly builds are available from **Settings → Updates**. Security fixes ship right away.
