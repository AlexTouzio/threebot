import Foundation

/// Where the chosen gateway is kept between launches. It is read back through `GatewayOrigin.parse`,
/// so an address a development build allowed (http loopback) is not used by a release build.
public struct OriginStore {
    static let key = "gatewayOrigin"
    private let defaults: UserDefaults
    private let allowInsecureLoopback: Bool

    public init(defaults: UserDefaults = .standard, allowInsecureLoopback: Bool) {
        self.defaults = defaults
        self.allowInsecureLoopback = allowInsecureLoopback
    }

    public func load() -> GatewayOrigin? {
        guard let text = defaults.string(forKey: OriginStore.key) else { return nil }
        return try? GatewayOrigin.parse(text, allowInsecureLoopback: allowInsecureLoopback)
    }

    /// The last address saved, valid or not, to prefill setup.
    public var lastEntered: String? { defaults.string(forKey: OriginStore.key) }

    public func save(_ origin: GatewayOrigin) {
        defaults.set(origin.url.absoluteString, forKey: OriginStore.key)
    }

    public func clear() {
        defaults.removeObject(forKey: OriginStore.key)
    }
}

/// Whether text on a page colour should be light, from the page's `theme-color`. The status bar and the
/// app's own sheets follow the Threebot theme rather than the system setting.
public enum ThemeTone {
    /// `true` when white text reads better than black on the colour (WCAG relative luminance below
    /// 0.179, where the two contrasts cross). Components are 0...1, sRGB.
    public static func isDark(red: Double, green: Double, blue: Double) -> Bool {
        func linear(_ c: Double) -> Double {
            let c = min(1, max(0, c))
            return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue) < 0.179
    }
}
