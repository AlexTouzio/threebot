# Contributing

```sh
npm run setup
npm run check
```

`npm run dev` serves the web app on port 5180 and proxies to a gateway on `127.0.0.1:3780`. `scripts/fixture.mts` runs the real gateway against a scripted T3, so most work needs no real agents.

To see the app with disposable data, run `node scripts/fixture.mts --scenario <name>` and open the printed URL, or `node scripts/local-pwa-dev.mts --scenario <name>` for hot reload. `interactions` covers questions, approvals and secret cards, including one that asks for several values (`fields`); `latest-t3` covers what newer T3 Code versions add (a child's approval in its parent chat, Force stop, one-time and policy-blocked routines, a Bot whose project was archived in T3 Code, a secret card with a sign-in link, T3's link, move and feedback cards pending and answered, its timeline items such as compactions, forks and background notices, and a request and an item newer than Threebot). `avatars` has many object avatars and answers the avatar editor's background drawings with a scripted definition. `release-notes` offers a fake next release with notes in T3 Code's format, gives the running version GitHub's generated notes and shows the "Updated to" notice, for Settings → Updates and the update button's popover (the button needs an installed copy run as a service, so it doesn't show in a fixture). `activity` puts fourteen Bots in different activities at once, with Alpha walking through a scripted turn and Theta waking for short runs, for checking the avatars. When T3 Code changes a contract Threebot reads, add it to a scenario in `scripts/fixture-scenarios.mts` and a check in `scripts/fixture.test.mts`.

Keep changes small and include a test. Bots are T3 Code threads. Build on the existing threads, projects, routines and environments.

## What to work on

[ROADMAP.md](ROADMAP.md) lists current work and ways to help. A small bug fix can go straight to a PR. For a bigger change, open a [proposal](https://github.com/swk-tools/threebot/issues/new?template=proposal.yml) for a scope decision before you build. Questions and ideas go in [Discussions](https://github.com/swk-tools/threebot/discussions).

Check [issues](https://github.com/swk-tools/threebot/issues) and [open PRs](https://github.com/swk-tools/threebot/pulls), including drafts. If someone is working on the same thing, offer a reproduction, test or review there first. For work that will take a while, a short note on the issue is enough. Say which part you're taking and link a draft or fork when you have one. An example would be “I'm handling the import limits. Could someone try a large workspace on Windows?”

If work overlaps, agree on one lead PR together. Maintainers can help bring over individual commits with their original authorship and credit the people who reported and tested the change. Link follow-up work with `Refs #123` and use `Closes #123` only when the whole issue is addressed.

PRs that are ready for review (not drafts) are reviewed, tested and merged daily. Each day's merges ship together in one release, which credits every contributor.
