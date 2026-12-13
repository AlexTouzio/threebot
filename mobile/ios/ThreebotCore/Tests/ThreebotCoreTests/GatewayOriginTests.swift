import XCTest
@testable import ThreebotCore

final class GatewayOriginTests: XCTestCase {
    private func parse(_ text: String, dev: Bool = false) throws -> GatewayOrigin {
        try GatewayOrigin.parse(text, allowInsecureLoopback: dev)
    }

    private func problem(_ text: String, dev: Bool = false) -> GatewayOrigin.Problem? {
        do { _ = try parse(text, dev: dev); return nil } catch { return error as? GatewayOrigin.Problem }
    }

    func testHttpsOriginIsNormalized() throws {
        let origin = try parse("  HTTPS://Bot.Example.COM  ")
        XCTAssertEqual(origin.url.absoluteString, "https://bot.example.com/")
        XCTAssertEqual(origin.displayName, "bot.example.com")
    }

    func testBareHostDefaultsToHttps() throws {
        XCTAssertEqual(try parse("bot.example.com").url.absoluteString, "https://bot.example.com/")
        XCTAssertEqual(try parse("machine.tailnet.ts.net:8443").url.absoluteString, "https://machine.tailnet.ts.net:8443/")
    }

    func testDefaultPortIsDropped() throws {
        XCTAssertEqual(try parse("https://bot.example.com:443").port, nil)
        XCTAssertEqual(try parse("https://bot.example.com:443"), try parse("https://bot.example.com"))
    }

    func testPastedThreebotLinkIsReducedToItsOrigin() throws {
        let origin = try parse("https://bot.example.com/?bot=scout&thread=abc#x")
        XCTAssertEqual(origin.url.absoluteString, "https://bot.example.com/")
    }

    func testRejectsEmptyAndMalformed() {
        XCTAssertEqual(problem(""), .empty)
        XCTAssertEqual(problem("   "), .empty)
        XCTAssertEqual(problem("bot example.com"), .invalid)
        XCTAssertEqual(problem("https://"), .missingHost)
        XCTAssertEqual(problem("https://-bad-.example.com"), .invalid)
        XCTAssertEqual(problem("https://bot.example.com:70000"), .invalid)
        XCTAssertEqual(problem("https://bot%2eexample.com"), .invalid)
    }

    func testRejectsOtherSchemes() {
        XCTAssertEqual(problem("ftp://bot.example.com"), .unsupportedScheme("ftp"))
        XCTAssertEqual(problem("javascript://alert(1)"), .unsupportedScheme("javascript"))
        XCTAssertEqual(problem("file:///etc/passwd"), .unsupportedScheme("file"))
    }

    func testRejectsCredentialsInTheAddress() {
        XCTAssertEqual(problem("https://me:secret@bot.example.com"), .credentials)
    }

    func testPlainHttpIsRefusedForRemoteHosts() {
        XCTAssertEqual(problem("http://bot.example.com"), .insecure("bot.example.com"))
        XCTAssertEqual(problem("http://192.168.1.20:3780", dev: true), .insecure("192.168.1.20"))
    }

    func testPlainHttpLoopbackOnlyInDevelopment() throws {
        XCTAssertEqual(problem("http://127.0.0.1:3780"), .insecure("127.0.0.1"))
        XCTAssertEqual(try parse("http://127.0.0.1:3780", dev: true).url.absoluteString, "http://127.0.0.1:3780/")
        XCTAssertEqual(try parse("http://localhost:3780", dev: true).host, "localhost")
        XCTAssertEqual(try parse("http://[::1]:3780", dev: true).url.absoluteString, "http://[::1]:3780/")
        // Without a scheme, a loopback address in development means the local http gateway.
        XCTAssertEqual(try parse("127.0.0.1:3780", dev: true).scheme, "http")
        XCTAssertEqual(try parse("127.0.0.1:3780").scheme, "https")
    }

    func testLoopbackDetection() {
        XCTAssertTrue(GatewayOrigin.isLoopback("127.0.0.1"))
        XCTAssertTrue(GatewayOrigin.isLoopback("127.10.0.3"))
        XCTAssertTrue(GatewayOrigin.isLoopback("[::1]"))
        XCTAssertTrue(GatewayOrigin.isLoopback("LOCALHOST"))
        XCTAssertFalse(GatewayOrigin.isLoopback("127.0.0.1.example.com"))
        XCTAssertFalse(GatewayOrigin.isLoopback("128.0.0.1"))
        XCTAssertFalse(GatewayOrigin.isLoopback("localhost.example.com"))
    }

    func testMatchesOnlyTheExactOrigin() throws {
        let origin = try parse("https://bot.example.com")
        XCTAssertTrue(origin.matches(URL(string: "https://bot.example.com/api/bots")!))
        XCTAssertTrue(origin.matches(URL(string: "https://BOT.example.com:443/?bot=a")!))
        XCTAssertFalse(origin.matches(URL(string: "http://bot.example.com/")!))
        XCTAssertFalse(origin.matches(URL(string: "https://bot.example.com:8443/")!))
        XCTAssertFalse(origin.matches(URL(string: "https://evil.bot.example.com/")!))
        XCTAssertFalse(origin.matches(URL(string: "https://bot.example.com.evil.com/")!))
    }

    func testMatchesWebKitSecurityOrigins() throws {
        let origin = try parse("https://bot.example.com")
        XCTAssertTrue(origin.matches(scheme: "https", host: "bot.example.com", port: 0))
        XCTAssertTrue(origin.matches(scheme: "https", host: "bot.example.com", port: 443))
        XCTAssertFalse(origin.matches(scheme: "https", host: "bot.example.com", port: 8443))
        let loopback = try parse("http://[::1]:3780", dev: true)
        XCTAssertTrue(loopback.matches(scheme: "http", host: "::1", port: 3780))
        XCTAssertTrue(loopback.matches(scheme: "http", host: "[::1]", port: 3780))
    }

    func testOriginStoreRevalidatesOnLoad() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "threebot-tests-\(UUID().uuidString)"))
        let dev = OriginStore(defaults: defaults, allowInsecureLoopback: true)
        XCTAssertNil(dev.load())
        dev.save(try parse("http://127.0.0.1:3780", dev: true))
        XCTAssertEqual(dev.load()?.url.absoluteString, "http://127.0.0.1:3780/")
        // A release build reading the same settings refuses the http loopback address.
        let release = OriginStore(defaults: defaults, allowInsecureLoopback: false)
        XCTAssertNil(release.load())
        XCTAssertEqual(release.lastEntered, "http://127.0.0.1:3780/")
        release.clear()
        XCTAssertNil(dev.load())
    }

    func testThemeTone() {
        XCTAssertTrue(ThemeTone.isDark(red: 0, green: 0, blue: 0))
        XCTAssertTrue(ThemeTone.isDark(red: 0.1, green: 0.1, blue: 0.12))
        XCTAssertFalse(ThemeTone.isDark(red: 1, green: 1, blue: 1))
        XCTAssertFalse(ThemeTone.isDark(red: 0.96, green: 0.96, blue: 0.95))
    }
}
