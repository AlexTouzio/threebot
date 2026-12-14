# Team mode

Team mode lets several people share one Threebot: a small business on one machine or VM, for example.
Everyone signs in with their own username and password. Admins decide who can use which Bot, with the
same access model as OpenBot's servers.

Team mode stays off until the first invite is accepted. Until then, Threebot works exactly as before.

## People

| | Owner | Admin | Member |
|---|---|---|---|
| Signs in with | the app password (or Cloudflare Access, Tailscale) | their username | their username |
| Bots | manage every Bot | manage every Bot | by access level (below) |
| Makes new Bots | ✓ | ✓ | ✓ |
| Deletes Bots and rooms | ✓ | ✓ | – |
| Settings, providers, vault, machines, remote access, MCP, updates | ✓ | ✓ | – |
| Invites people, edits roles | ✓ | ✓ | – |

## Access levels

Each Bot has one of four levels for each member:

| Level | The member can |
|---|---|
| `none` | Not see the Bot. Lists, live updates and streams leave it out, and its routes refuse. |
| `view` | Read its conversations, files and memory. Every write is refused. |
| `chat` | Also send, react, stop, start new conversations and side chats, and answer its prompts and approvals. |
| `manage` | Also change its settings, instructions, memory and routines. Deleting stays admin-only. |

- **Everyone** holds a level for each Bot. A Bot it doesn't list gets `manage`, so a new Bot is open to
  the whole team until an admin closes it.
- **Custom roles** hold a name, a level for each Bot (`none` for a Bot they don't list), and their members.
- **A member gets the highest level** of Everyone and of each role that names them. Admins always manage.
- **Saving needs the current revision.** Admins save the whole set with the revision they read. If another
  admin saved in between, the save gets 409 and the editor reloads. Removing a person takes them out of
  every role. A deleted Bot loses its levels.
- **The model comes from OpenBot's `agent-access-v1`.** There, the server role (Member or Admin) and
  custom roles are set from the Members page.

## Rooms

Every member can read and use rooms (group chats with several Bots), like OpenBot's channels. Creating a
room or adding a Bot to one needs `chat` on that Bot. Deleting a room is admin-only.

## Inviting someone

1. Set an app password first (Settings → Remote access). Without one, anyone who can open the app would be the owner.
2. Settings → Team → Invite someone. Choose member or admin.
3. Send the link. It works once and expires after 7 days. The person picks a username and password.

## Who wrote what

Messages that members send are prefixed with their name, for example `[Marie] draft the newsletter`. The
Bot and teammates can see who asked.

## How it is enforced

- **Gateway API.** Members are default-deny. Only the routes listed in `server/team-access.mts` are open to
  them, each checked against their level for the Bot it touches. The checkpoint is `server/team.mts`.
- **T3 chat socket.** A member's socket is filtered request by request (`server/team-ws.mts`). Requests below
  the member's level never reach T3. Lists and live streams come back without Bots at `none` and their
  conversations.
- **Changes apply immediately.** Changing levels or roles, and disabling, removing or demoting someone,
  take effect on open sessions without a new sign-in.

## Limits

These match OpenBot's documented limits.

- **Levels are a rule inside the app, not a wall between Bots.** All Bots run as the same OS user. A Bot
  with full access can read another Bot's folder or the vault key, and T3's own agent tools can read other
  conversations. OpenBot says the same of its levels: "an agent with Full access can still read the files
  of other agents on the host." For real isolation between people, give each person (or each department)
  their own VM.
- **Attachment downloads aren't checked against their Bot.** Their ids are random. OpenBot lists the same
  limit for its attachments route.
- **Members only use this machine.** Bots on linked machines, the live browser view (Computer panel),
  routine history, the projects board, file snapshots and drafts review are admin-only for now.
