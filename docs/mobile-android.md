# Mobile Setup — Android

Install Threebot as a Chrome WebAPK on Android for native app-drawer integration, rich push notifications with Bot avatars, camera/photo/file attachments, and direct Android Share Sheet support.

New to using T3 Code from your phone? Start with [Use T3 Code from your phone](phone-access.md) for the short version and how to pick a link.

## Prerequisites

- **Android** with **Google Chrome** (recommended for full WebAPK install, Web Push, and Share Target support).
- **HTTPS address** for your Threebot gateway: Tailscale (`https://<host>.<tailnet>.ts.net`), Cloudflare Access (`https://bot.example.com`), or a Cloudflare Quick Tunnel (`https://*.trycloudflare.com`).

## 1. Install as a Chrome WebAPK

1. Open your HTTPS Threebot URL in **Google Chrome** on Android and sign in.
2. Wait for the **Install app** prompt, or tap the **⋮ menu → Add to Home screen → Install** (choose **Install**, not "Create shortcut").
3. Chrome builds and installs a native **WebAPK** package. Threebot now appears in your app drawer, Android **Settings → Apps**, and the Android Share Sheet, and runs full-screen (`display: standalone`) with no browser address bar.
4. When your Threebot gateway updates, the verified service worker (`sw.js`) downloads only changed chunks, verifies their SHA-256 hashes, and refreshes the app shell automatically.

> Using Tailscale or a custom Cloudflare Access domain gives you a stable URL so your WebAPK install, push subscription, and Share Target stay linked across gateway restarts.

## 2. Push Notifications on Android

1. Open the installed Threebot app and go to **Settings → Notifications**.
2. Turn **Push notifications** on and tap **Allow** on the Android notification permission prompt.
3. Tap **Send test notification** to verify immediate delivery and inspect any error details directly in the pane.

### Android Notification Features

- **Bot faces & status-bar badges:** Notifications show the specific Bot's face (uploaded photo or rendered avatar) and a clean monochrome silhouette badge in Android's status bar. Threebot's service worker caches these as `data:` URLs (with compact fallbacks embedded in the push payload) so images still appear reliably when your phone is offline or behind Cloudflare Access.
- **Smart coalescing:** Repeated completions from the same Bot update one notification instead of flooding your shade. Routine completions use per-routine tags (`routine:<taskId>`), and approval/question requests use per-conversation tags (`waiting:<slug>:<threadId>`) with RFC 8030 `Topic` headers so waiting requests are never overwritten by normal completions.
- **Cross-device auto-dismiss:** When you answer an approval, question, or secret card on your desktop, Threebot sends a `resolved` push with the same tag so the stale Android notification clears automatically.
- **Background reliability:** If alerts arrive late while your phone is locked, open Android **Settings → Apps → Threebot** (and **Chrome**) → **Battery → Unrestricted**, and make sure **Mobile data & Wi-Fi → Background data** is enabled.

## 3. File, Photo & Camera Attachment Picker

Tap **`+`** in any Bot or Room composer to attach content:

- **Camera:** Capture a new photo directly into the composer (useful for whiteboards, receipts, or hardware debugging).
- **Photos / Media:** Pick one or multiple screenshots, photos, or videos from your gallery.
- **Files:** Attach PDFs, Office documents, JSON/CSV exports, logs, ZIPs, or text files from Android's document picker or cloud storage providers.
- **Voice dictation & audio:** Tap the microphone button in the composer to dictate or send audio notes (grant microphone permission when prompted).

Attachments upload through T3 Code's signed upload URLs (`attachments.createUploadUrl`). Room messages support up to **10 files and 25 MB** total per message so every addressed Bot receives its own copy.

## 4. Android Share Target ("Share to a Bot")

Threebot's `manifest.webmanifest` registers a native Web Share Target (`POST /share-target`, `multipart/form-data`). Once installed as a Chrome WebAPK, **Threebot appears automatically in Android's Share Sheet**.

1. From Chrome, Photos, Files, YouTube, Gmail, or any other Android app, tap **Share**.
2. Select **Threebot** from the share targets.
3. Threebot's service worker caches the shared payload (title, text, URL, and up to **10 files, up to 100 MB per file**) locally in the Cache API and opens `/?share=<id>`.
4. Choose which **Bot** (or Room) should receive the share, optionally add instructions, and tap **Send**.

Supported shared file types include images, videos, audio, plain text, PDFs, JSON, ZIP archives, and Word/Excel/PowerPoint documents.

## 5. Remote Access & Phone OAuth on Android

- **Tailscale (`*.ts.net`):** Install the Tailscale Android app, sign in to your tailnet, and enable the VPN toggle. Open `https://<machine>.<tailnet>.ts.net` (or your `svc:threebot` failover address) in Chrome and install the WebAPK. Tailscale Serve authenticates your account automatically.
- **Cloudflare Access:** Sign in with Google inside Chrome or the WebAPK. Set a long session duration (e.g., 1 month) in Cloudflare Zero Trust to avoid frequent re-authentication.
- **MCP OAuth PKCE on Android:** When signing in to an OAuth MCP server (Claude/Codex) from Android, approving in Chrome redirects to `http://127.0.0.1:<port>/...` and shows **This site can't be reached** (expected, since the callback server lives on your T3 Code host). Copy the full failed URL from Chrome's address bar, switch back to Threebot's sign-in dialog, paste it, and submit to finish the PKCE exchange securely on the host.
