import Foundation

/// Links to a Bot's chat: `/?bot=<encoded reference>`, the route `shared/deep-link.mts` defines and
/// the web app reads at launch and keeps in the address while a Bot is open.
public enum BotLink {
    /// The app's own URL scheme, for Shortcuts and other apps: `threebot://open?bot=<slug>`.
    public static let appScheme = "threebot"

    /// A Bot reference as the page keeps it: a slug, or `archived:<thread id>`.
    /// The same pattern as `BOT` in shared/deep-link.mts.
    public static func isValidReference(_ value: String) -> Bool {
        guard let first = value.unicodeScalars.first, value.unicodeScalars.count <= 200, isAlphanumeric(first) else { return false }
        return value.unicodeScalars.allSatisfy { isAlphanumeric($0) || $0 == ":" || $0 == "_" || $0 == "-" }
    }

    /// A reference that names a live Bot, so a link to it works on any device signed in to the gateway.
    /// Archived references (`archived:<thread>`) are kept out of shared links.
    public static func isShareable(_ value: String) -> Bool {
        isValidReference(value) && !value.contains(":")
    }

    /// `origin/?bot=<reference>`, encoded as `encodeURIComponent` does.
    public static func url(for reference: String, on origin: GatewayOrigin) -> URL? {
        guard isValidReference(reference) else { return nil }
        var components = URLComponents(url: origin.url, resolvingAgainstBaseURL: false)!
        components.percentEncodedQuery = "bot=" + encode(reference)
        return components.url
    }

    /// The link to share for the Bot open in the page, if one is open.
    public static func shareURL(forPage url: URL?, on origin: GatewayOrigin) -> URL? {
        guard let reference = botReference(in: url, on: origin), isShareable(reference) else { return nil }
        return self.url(for: reference, on: origin)
    }

    /// The Bot the page shows: its `bot` parameter, when the page is on the gateway.
    public static func botReference(in url: URL?, on origin: GatewayOrigin) -> String? {
        guard let url, origin.matches(url),
              let value = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "bot" })?.value,
              isValidReference(value) else { return nil }
        return value
    }

    /// Where an app link opens: `threebot://open?bot=<slug>` is that Bot's chat, `threebot://open`
    /// the app's start page. Anything else, or a malformed Bot, is nil: a link from another app is
    /// external input, and it only ever picks a page on the gateway the person already set up.
    public static func target(forAppURL url: URL, on origin: GatewayOrigin) -> URL? {
        guard url.scheme?.lowercased() == appScheme, url.host?.lowercased() == "open",
              url.path.isEmpty || url.path == "/" else { return nil }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        guard let reference = items.first(where: { $0.name == "bot" })?.value else { return origin.url }
        return self.url(for: reference, on: origin)
    }

    private static func isAlphanumeric(_ scalar: Unicode.Scalar) -> Bool {
        ("a"..."z").contains(scalar) || ("A"..."Z").contains(scalar) || ("0"..."9").contains(scalar)
    }

    private static func encode(_ value: String) -> String {
        var allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
        allowed.insert(charactersIn: "-_.!~*'()")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}
