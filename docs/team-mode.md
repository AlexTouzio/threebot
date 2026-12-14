# Team mode

Team mode lets several people share one Threebot: a small business on one machine or VM, for example.
Everyone signs in with their own username and password. Each Bot is either **shared** (the whole team
sees and uses it) or **private** (only its owner sees it).

Team mode stays off until the first invite is accepted. Until then, Threebot works exactly as before.

## Roles

| | Owner | Admin | Member |
|---|---|---|---|
| Signs in with | the app password (or Cloudflare Access, Tailscale) | their username | their username |
| Chats with shared Bots | ✓ | ✓ | ✓ |
| Creates Bots | ✓ | ✓ | ✓ (private to them at first) |
| Sees private Bots | all | all | only their own |
| Settings, providers, vault, machines, remote access, MCP, updates | ✓ | ✓ | – |
| Invites and manages people | ✓ | ✓ | – |

## Inviting someone

1. Set an app password first (Settings → Remote access). Without one, anyone who can open the app would be the owner.
2. Settings → Team → Invite someone. Choose member or admin.
3. Send the link. It works once and expires after 7 days. The person picks a username and password.

## Who wrote what

Messages that members send are prefixed with their name, for example `[Marie] draft the newsletter`. The
Bot and teammates can see who asked.

## How it is enforced

- **Gateway API.** Members are default-deny. Only chat-related routes are open to them, and each one is
  checked against the Bots they can see. The rules are in `server/team-access.mts`; the checkpoint is
  `server/team.mts`.
- **T3 chat socket.** A member's socket is filtered request by request (`server/team-ws.mts`). Requests for
  conversations they can't see never reach T3. Lists and live streams come back without other people's
  private Bots and conversations.
- **Changes apply immediately.** Disabling, removing or demoting someone, and switching a Bot between
  shared and private, take effect on open sessions without a new sign-in.

## Limits

- **Private is a boundary inside the app, not on the machine.** All Bots run as the same OS user. A Bot
  told to read another Bot's folder, or the vault key, can do it. For real isolation between people,
  give each person (or each department) their own VM.
- **Members only use this machine.** Bots on linked machines, the live browser view (Computer panel),
  routine history, the projects board, file snapshots and drafts review are admin-only for now.
- **One owner password.** The owner signs in with the app password. There is no "owner" username.
