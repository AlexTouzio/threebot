import Foundation

/// A navigation as WebKit asks about it, without WebKit types so the rules can be tested anywhere.
public struct WebNavigation: Sendable {
    public var url: URL
    /// `targetFrame?.isMainFrame ?? true`.
    public var isMainFrame: Bool
    /// `targetFrame == nil`: a link or `window.open` asking for a new window.
    public var opensNewWindow: Bool
    /// A tapped link or submitted form (or a page navigation right after one).
    public var userInitiated: Bool
    /// The page went to the gateway's sign-in (Cloudflare Access) and has not come back yet. Its
    /// identity provider's pages (GitHub, Okta, a one-time code...) load in the app on the way.
    public var inSignInFlow: Bool

    public init(url: URL, isMainFrame: Bool = true, opensNewWindow: Bool = false, userInitiated: Bool = false, inSignInFlow: Bool = false) {
        self.url = url
        self.isMainFrame = isMainFrame
        self.opensNewWindow = opensNewWindow
        self.userInitiated = userInitiated
        self.inSignInFlow = inSignInFlow
    }
}

public enum NavigationDecision: Equatable, Sendable {
    /// Load it where WebKit asked.
    case allow
    /// The gateway's app page (`/`, any query) asked for a new window: show it in the app's main view.
    case loadInMainView
    /// Any other gateway URL asked for a new window (Open original file, a T3 or docs page): show it
    /// in a document sheet, so the app page keeps its place and there is always a way back to it.
    case openDocument
    /// Not the gateway: hand it to iOS (Safari, Mail, Phone), and only when the person asked for it.
    case openExternally
    case cancel
}

public enum MediaCaptureKind: Sendable { case camera, microphone, cameraAndMicrophone }
public enum MediaCaptureDecision: Equatable, Sendable { case grant, prompt, deny }

/// What the web view may do. Only the gateway's own pages load in the app; the sign-in pages of
/// Cloudflare Access (which may sit in front of a remote gateway), and the identity provider it hands
/// the page to, load in it too, so the session cookie lands in the app. Everything else leaves the
/// app, and only on a tap.
public struct WebPolicy: Sendable {
    public let origin: GatewayOrigin

    /// Hosts whose pages sign in to the gateway and send the page back to it.
    public static let signInHostSuffixes = [".cloudflareaccess.com"]

    /// Schemes iOS opens in another app when a link is tapped.
    static let externalSchemes: Set<String> = ["http", "https", "mailto", "tel", "sms"]

    public init(origin: GatewayOrigin) { self.origin = origin }

    public func isSignInPage(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https", let host = url.host?.lowercased() else { return false }
        return WebPolicy.signInHostSuffixes.contains { host.hasSuffix($0) && host.count > $0.count }
    }

    /// A `blob:` URL the gateway's page made.
    public func isGatewayBlob(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "blob", let inner = URL(string: String(url.absoluteString.dropFirst(5))) else { return false }
        return origin.matches(inner)
    }

    public func decide(_ navigation: WebNavigation) -> NavigationDecision {
        let url = navigation.url
        let scheme = url.scheme?.lowercased() ?? ""
        let topLevel = navigation.isMainFrame || navigation.opensNewWindow

        switch scheme {
        case "about":
            return ["about:blank", "about:srcdoc"].contains(url.absoluteString) ? .allow : .cancel
        case "blob":
            guard isGatewayBlob(url) else { return .cancel }
            return navigation.opensNewWindow ? .openDocument : .allow
        case "data":
            // Inline documents the page builds (previews in frames); never a whole page.
            return topLevel ? .cancel : .allow
        default:
            break
        }

        if (scheme == "https" || scheme == "http") && origin.matches(url) {
            guard navigation.opensNewWindow else { return .allow }
            return isAppPage(url) ? .loadInMainView : .openDocument
        }
        if isSignInPage(url) {
            return navigation.opensNewWindow ? .loadInMainView : .allow
        }
        if navigation.inSignInFlow && navigation.isMainFrame && !navigation.opensNewWindow && scheme == "https" {
            return .allow
        }
        if !topLevel {
            // Frames inside the gateway's page (embeds); the page's own CSP decides what may load.
            return scheme == "https" || scheme == "http" ? .allow : .cancel
        }
        if WebPolicy.externalSchemes.contains(scheme) && (navigation.userInitiated || navigation.opensNewWindow) {
            return .openExternally
        }
        // A redirect or script sending the whole page elsewhere, or a scheme with no business here.
        return .cancel
    }

    /// The main frame's response, after any redirects: the page must still be the gateway, its sign-in,
    /// or (during a sign-in) the identity provider's https pages.
    public func decideResponse(url: URL, userInitiated: Bool, inSignInFlow: Bool = false) -> NavigationDecision {
        if origin.matches(url) || isSignInPage(url) || isGatewayBlob(url) || url.absoluteString == "about:blank" { return .allow }
        let scheme = url.scheme?.lowercased() ?? ""
        if inSignInFlow && scheme == "https" { return .allow }
        return userInitiated && WebPolicy.externalSchemes.contains(scheme) ? .openExternally : .cancel
    }

    /// Camera and microphone for the gateway's own page only, never for a frame inside it. The
    /// microphone (voice input and voice chat) is granted, so the page asks once, through iOS; the
    /// camera stays a per-use question.
    public func mediaCapture(_ kind: MediaCaptureKind, scheme: String, host: String, port: Int, isMainFrame: Bool) -> MediaCaptureDecision {
        guard isMainFrame, origin.matches(scheme: scheme, host: host, port: port) else { return .deny }
        return kind == .microphone ? .grant : .prompt
    }

    /// Whether a security origin may use the page's JavaScript dialogs (alert, confirm, prompt).
    public func allowsDialogs(scheme: String, host: String, port: Int, isMainFrame: Bool) -> Bool {
        isMainFrame && origin.matches(scheme: scheme, host: host, port: port)
    }

    /// The web app itself, served at `/`. Every other gateway path (`/t3/...`, `/api/file-snapshots/...`,
    /// `/welcome/...`) is a file or a page with no way back to the app, so it never replaces the app.
    private func isAppPage(_ url: URL) -> Bool { url.path.isEmpty || url.path == "/" }
}
