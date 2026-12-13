# Threebot for iPhone

A small SwiftUI app that opens your Threebot gateway's web app in a `WKWebView`. It uses the same
gateway, Bots and frontend as the browser. Native parts are kept to what the web view can't do well:

- **Setup**: the gateway address is checked (`GET /api/session`) and saved. Only `https://` is accepted,
  except loopback `http://` (`127.0.0.1`, `localhost`, `::1`) in Debug builds for the Simulator.
  A pasted Threebot link is reduced to its origin. **Change Server** in Settings switches gateways;
  Cancel returns to the page as it was.
- **Bot switcher**: a slim handle on the right edge (tap it or swipe it in) opens a sheet listing the
  gateway's Bots from `GET /api/bots`. The request is signed in with the page's own cookies, so there's
  no second sign-in. The list shows the main Bot first, then pinned Bots, then the rest; hidden Bots
  show up only in search. Tapping a Bot opens `/?bot=<encoded slug>`.
- **Share**: the sheet shares or copies the open Bot's link (`/?bot=<slug>`). Any row's context menu
  does the same for that Bot.
- **App links**: `threebot://open?bot=<slug>` opens that Bot on the saved gateway, and `threebot://open`
  opens the start page. Use them from Shortcuts or other apps.

Version 0.1.54, bundle ID `dev.threebot.mobile`, iPhone, iOS 17 or later.

## Layout

```
mobile/ios/
  project.yml              XcodeGen spec (Threebot.xcodeproj is generated, not checked in)
  Threebot/                the app target
    Info.plist             permissions, ATS, threebot:// scheme
    Assets.xcassets        app icon (web/public/icon-maskable-512.png, flattened to 1024px)
    Sources/
      ThreebotApp.swift    app entry, AppModel (saved gateway, app links), RootView
      WebController.swift  the WKWebView and every WebKit delegate decision
      ShellView.swift      edge-to-edge page, panel handle, failure screen
      ControlPanel.swift   Bot switcher, share, settings
      BotSwitcher.swift    the Bot list and avatars, using the page's cookies
      SetupView.swift      address entry and check
      DocumentView.swift   gateway files in a sheet; share sheet for downloads
  ThreebotCore/            Swift package, Foundation only: all the rules, unit tested
    Sources/ThreebotCore/
      GatewayOrigin.swift  address parsing and validation, origin matching
      BotLink.swift        /?bot= links, current Bot, threebot:// links
      BotDirectory.swift   GET /api/bots contract, order, search
      WebPolicy.swift      what loads in the app, what leaves it, camera/mic, dialogs
      GatewayCookies.swift the Cookie header the page would send
      GatewayClient.swift  /api/session, /api/bots, avatars (no cookies kept, no redirects followed)
      OriginStore.swift    saved gateway (re-validated on load), theme tone
    Tests/ThreebotCoreTests/
```

The app target only adapts WebKit and SwiftUI to `ThreebotCore`. Each decision about a URL, an origin
or the Bot list lives in the package, where `swift test` covers it without a simulator.

## Build and test (macOS)

Requirements: Xcode 15.3 or later (Xcode 16 recommended) with an iOS 17+ Simulator runtime, and
[XcodeGen](https://github.com/yonaskolb/XcodeGen) 2.38 or later (`brew install xcodegen`).
Run these from `mobile/ios`:

```sh
# 1. Rules and contract tests on the Mac itself (no simulator needed)
swift test --package-path ThreebotCore

# 2. The same tests on an iOS Simulator
(cd ThreebotCore && xcodebuild test -scheme ThreebotCore \
  -destination 'platform=iOS Simulator,name=iPhone 16,OS=latest' \
  -derivedDataPath ../build/core)

# 3. Generate the project and build the app for the Simulator, Debug and Release, unsigned
xcodegen generate
xcodebuild build -project Threebot.xcodeproj -scheme Threebot -configuration Debug \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath build CODE_SIGNING_ALLOWED=NO
xcodebuild build -project Threebot.xcodeproj -scheme Threebot -configuration Release \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath build CODE_SIGNING_ALLOWED=NO
```

If `iPhone 16` isn't installed, choose a device from `xcrun simctl list devices available`.

To run it, start the gateway on the Mac (`npm start` at the repository root, or `threebot up`), then:

```sh
xcrun simctl boot "iPhone 16" 2>/dev/null; open -a Simulator
xcrun simctl install booted build/Build/Products/Debug-iphonesimulator/Threebot.app
xcrun simctl launch booted dev.threebot.mobile
# Enter http://127.0.0.1:3780 (Debug builds only). Then try an app link:
xcrun simctl openurl booted "threebot://open?bot=<slug>"
```

You can also open `Threebot.xcodeproj` in Xcode and press Run. To run on an iPhone, pick your team under
Signing & Capabilities. The phone needs a gateway reachable over https, such as its Tailscale or
Cloudflare address. Debug builds enable Safari's Web Inspector for the page (Develop menu).

## How the page is handled

- **Chrome and insets**: no native bar. The web view is full screen and the page pads itself with
  `env(safe-area-inset-*)` (it uses `viewport-fit=cover`). The scroll view's automatic insets are off so
  the padding isn't doubled. The status bar and the native sheets follow the page's `theme-color`, so a
  dark Threebot theme gets light status-bar text even when the phone is in light mode.
- **Back and swipes**: WebKit's own back/forward swipe is off, because the page has its own left-edge
  back swipe and forward swipe (`web/src/lib/useEdgeSwipe.ts`). The panel handle sits on the right edge,
  away from it, and hides while the keyboard is up.
- **No JavaScript bridge**: the page gets no script message handler and no injected script, so nothing
  a page runs can reach native code. The app only reads the page's URL and theme colour, and loads
  gateway URLs into it.
- **Navigation**: gateway pages load in the app. Cloudflare Access sign-in pages load in it too, and
  so do the identity provider's https pages it hands off to, until the page is back on the gateway.
  That way the session cookie lands in the app. If the site opens the app page (`/?bot=...`) in a new
  window, it loads in the main view. Any other gateway URL it opens in a new window (`/t3/...`,
  `/api/file-snapshots/...`, docs) opens in a sheet, so the app page is never replaced by a file with
  no way back. A file the sheet can't show goes to the share sheet. Other `http(s)`, `mailto:`,
  `tel:` and `sms:` links go to iOS (Safari, Mail, Phone), and only on a tap or a new window. A script or
  redirect that tries to send the whole page elsewhere is stopped. `javascript:`, `file:`, top-level
  `data:` and unknown schemes never load. A main-frame response that ends up off the gateway is refused.
- **Camera and microphone**: only the gateway's own top-level page may ask. The microphone (voice input,
  voice chat) is granted after iOS's one-time prompt. The camera is asked about each time. Frames inside
  the page and other sites are refused. Browser voice input (`SpeechRecognition`) also needs iOS's
  speech recognition prompt, so `NSSpeechRecognitionUsageDescription` is in Info.plist.
- **Files**: `<input type="file">` uses iOS's picker (Photo Library, Take Photo, Choose File).
  Downloads, including attachments and files the page builds (`blob:`), go to the share sheet: Save to
  Files, Save Image, AirDrop and other apps.
- **Clipboard and media**: the page's copy buttons use the web clipboard API. Inline playback is on,
  and audio plays without a second tap, so voice replies play right away.
- **Dialogs**: `alert`, `confirm` and `prompt` (used by Memory's Forget and new sidebar sections) show
  as iOS alerts, but only for the gateway's top-level page.
- **Keyboard**: WebKit keeps the focused field visible and reports the keyboard to the page through
  `visualViewport`. The web view is not resized under the keyboard, so the page's own layout handles it,
  as it does in Safari.
- **Failures**: if the gateway can't be reached, a native screen offers Try Again and Change Server. If
  iOS ends the page's process under memory pressure, the page reloads by itself. During setup,
  an address that can't be reached right now (offline, Tailscale off) can still be saved with **Use
  This Address Anyway**. An address that answers but isn't Threebot can't.

## Notifications

iOS doesn't give `WKWebView` apps the Web Push API or web notification permission, and this app adds no
native push service. So background notifications use the existing web notifications through the Home
Screen web app instead. Settings › Notifications explains how and has an **Open in Safari** button. In
Safari: Share › Add to Home Screen, open Threebot from the Home Screen, sign in, and turn on
notifications in its settings. Both apps show the same gateway and Bots.

## Limitations

- The [Mobile workflow](../../.github/workflows/mobile.yml) runs the core tests and builds for
  the iOS Simulator. To install on an iPhone, select your signing team in Xcode.
- No native push notifications (see above), no widgets, no Home Screen quick actions, no share
  extension.
- Universal links aren't possible for self-hosted gateways (each has its own domain). Use
  `threebot://open?bot=<slug>` instead.
- Sign-in pages that block embedded browsers, such as Google's OAuth, fail inside the app. Cloudflare
  Access with a one-time PIN, GitHub or most enterprise providers work.
- OAuth popups from Connect Apps open in Safari, so the provider's callback runs
  there. If a connection needs the app's session at the callback, finish it in Safari or the Home Screen
  web app.
- Switching Bots from the native sheet reloads the page at `/?bot=<slug>`, the web app's launch route.
  It does not use in-page navigation.
- `NSAllowsLocalNetworking` is in the shared Info.plist. Release builds still refuse `http://` in code
  (`GatewayOrigin.parse`), and a saved Debug loopback address is dropped when a Release build starts.
- This preview has no App Store or TestFlight release.
