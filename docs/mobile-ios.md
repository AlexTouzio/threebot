# Mobile Setup — iOS

Install Threebot on your iPhone or iPad as a Home Screen PWA with iOS 16.4+ Web Push notifications, secure remote access over Tailscale or Cloudflare Access, phone MCP OAuth sign-in, and share workflows.

New to using T3 Code from your phone? Start with [Use T3 Code from your phone](phone-access.md) for the short version and how to pick a link.

## Prerequisites

- **iOS or iPadOS 16.4 or newer** (required by Apple for Home Screen Web Push).
- **HTTPS address** for your Threebot gateway: Tailscale (`https://<host>.<tailnet>.ts.net`), Cloudflare Access on your own domain (`https://bot.example.com`), or a Cloudflare Quick Tunnel (`https://*.trycloudflare.com`). Plain `http://` links cannot register Web Push on iOS.
- **Safari** for the Home Screen installation step. Third-party browsers on iOS (Chrome, Firefox, Arc) cannot install Web Push-enabled PWAs.

## 1. Install Threebot via Safari Add to Home Screen

1. Open your HTTPS Threebot URL in **Safari** and sign in (via Tailscale, Google/Cloudflare Access, or your Threebot password).
2. Tap the **Share** button (the square with an upward arrow in Safari's bottom toolbar).
3. Scroll down and tap **Add to Home Screen**.
4. Confirm the name (`Threebot`) and tap **Add**.
5. Close Safari and open Threebot **from the new Home Screen icon**.

> Always use the Home Screen icon rather than a Safari tab. iOS runs it full-screen (`display: standalone`) and unlocks Web Push notifications and persistent app sessions only inside an installed Home Screen web app.

## 2. Enable iOS 16.4+ Web Push Notifications

1. Open Threebot from your **Home Screen icon**.
2. Go to **Settings → Notifications** and turn **Push notifications** on (or send a message to a Bot to trigger the prompt).
3. Tap **Allow** on the iOS system notification dialog.
4. Tap **Send test notification** in **Settings → Notifications** to confirm end-to-end delivery. The pane displays your current permission state, active subscription, device count, and any exact failure reason if delivery fails.

### iOS Push Behavior & Requirements

- **HTTPS and non-localhost VAPID contact:** Apple's push service (`web.push.apple.com`) rejects subscriptions signed with a `localhost` VAPID contact. Threebot signs pushes with `VAPID_SUBJECT` when configured, falling back to `APP_URL` or the HTTPS origin you subscribed from. If your gateway sits behind a reverse proxy and iOS rejects subscription, set `APP_URL=https://<your-host>` or `VAPID_SUBJECT=mailto:you@example.com` in `~/.threebot/.env` and restart.
- **Presence-based suppression (no silent drops):** Safari revokes a push subscription after three pushes that fail to show a visible notification. Threebot's service worker always displays every push it receives, and the gateway suppresses pushes for the conversation currently open on your phone using active presence heartbeats (`POST /api/push/presence`).
- **Notification stacking & deep links:** iOS does not coalesce notifications with the same tag the way Android does, so multiple alerts stack in Notification Center. Tapping any notification opens the exact Bot, Room, routine thread, or pending approval/question card.
- **Per-Bot & per-routine controls:** Mute noisy Bots individually in **Bot Details → Notifications**. Own-thread routines start silent by default; opt in per routine under **Bot Details → Routines**.
- **iOS system settings:** Verify **iOS Settings → Notifications → Threebot** has **Allow Notifications**, **Lock Screen**, and **Banners** enabled, and allow Threebot through Focus modes if you want alerts during work or sleep hours.

## 3. Remote Access Sign-In on iPhone & iPad

### Tailscale (`*.ts.net`) — Recommended

1. Enable **Tailscale** in **Settings → Remote access** on the machine running Threebot (requires [HTTPS certificates](https://login.tailscale.com/admin/dns) enabled in your tailnet).
2. Install the **Tailscale** app from the iOS App Store, sign in to the same tailnet, and turn the VPN toggle on.
3. Open `https://<machine>.<tailnet>.ts.net` (or your shared failover URL `https://threebot.<tailnet>.ts.net` if you host `svc:threebot`) in Safari and add it to your Home Screen.
4. Tailscale Serve authenticates your tailnet identity automatically — no Threebot password prompt is required.

### Cloudflare Access (Custom Domain + Google Sign-In)

1. Configure your custom domain following the [Cloudflare Access guide](cloudflare-access.md).
2. Open `https://bot.example.com` in Safari, complete Google sign-in, and add it to your Home Screen.
3. Launch from the Home Screen icon; Google sign-in runs inside the app the first time and persists until your Cloudflare Access session expires. Set **Session Duration** to 1 month in Cloudflare Zero Trust so you aren't asked to sign in every day.

### Cloudflare Quick Tunnel (`trycloudflare.com`)

- Works without a Cloudflare account after setting a Threebot password.
- Because quick-tunnel hostnames change every time Threebot restarts, the browser treats each restart as a new origin (requiring re-adding to the Home Screen and re-subscribing to push). Use Tailscale or a named Cloudflare Tunnel for permanent daily phone use.

## 4. Phone OAuth PKCE Flow (MCP Server Sign-In)

When a Claude or Codex Bot connects to an OAuth-protected MCP server, the agent starts an OAuth 2.0 + PKCE flow bound to a `http://127.0.0.1:<port>/...` callback on the computer running T3 Code. On an iPhone or iPad, that localhost callback cannot reach your host computer directly:

1. Tap **Sign in** on the MCP sign-in notice in chat or in **Settings → Apps**.
2. Approve the sign-in in the browser window that opens.
3. After approval, the browser redirects to `http://127.0.0.1:...` and shows **"Safari cannot open the page because it could not connect to the server"** — this is expected.
4. Tap the address bar, copy the **entire failed callback URL** (including `?code=...&state=...`).
5. Return to Threebot's MCP sign-in dialog, paste the URL into the callback field, and submit.

Threebot passes the callback URL to T3 Code (`provider.mcpSignIn.complete`), which finishes the PKCE token exchange locally on the host machine without ever exposing codes or tokens in chat history.

## 5. PWA Share Target on iOS

Threebot registers a Web Share Target at `/share-target` (accepting `title`, `text`, `url`, and up to 10 files / 100 MB each) that opens the **Share to a Bot** picker at `/?share=<id>`.

Because iOS Safari does not yet add `manifest.webmanifest` `share_target` entries directly to the native iOS Share Sheet, you have two easy ways to share from other apps on iPhone/iPad:

- **Apple Shortcuts (one-time 30-second setup):**
  1. Open the **Shortcuts** app and tap **+** to create a new Shortcut named **Send to Threebot**.
  2. Enable **Show in Share Sheet** (accept URLs and Text).
  3. Add **URL Encode** for the Shortcut Input, then add **Open URLs** pointing to:
     `https://<your-threebot-host>/share-target?text=<URL Encoded Input>`
  4. Now tap **Share → Send to Threebot** in Safari, X, Mail, or Notes to open the Share-to-Bot chooser straight inside Threebot.
- **Direct composer attachments:** Tap **`+`** in any Bot or Room composer to attach Photos, Videos, Camera captures, or files from iCloud Drive / On My iPhone.

## 6. Mobile Navigation Tips

- **Left-edge swipe:** Swipe right from the left edge of a chat to return to your Bot and Room list.
- **Swipe to reply:** Swipe a message bubble to quote-reply cleanly on small screens.
- **Work** shows the number of requests that need you. Tap it in the sidebar to approve tool calls, answer questions or handle secret requests across all Bots.
- **Memory & Instructions:** On phones, open a Bot's header to reach **Memory**, **Instructions**, **Skills**, and **Routines** from the details sheet.
