import XCTest
@testable import ThreebotCore
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

final class GatewayCookiesTests: XCTestCase {
    private func cookie(_ name: String, _ value: String, domain: String, path: String = "/", secure: Bool = false, expires: Date? = nil) -> HTTPCookie {
        var properties: [HTTPCookiePropertyKey: Any] = [.name: name, .value: value, .domain: domain, .path: path]
        if secure { properties[.secure] = "TRUE" }
        if let expires { properties[.expires] = expires }
        return HTTPCookie(properties: properties)!
    }

    private let url = URL(string: "https://bot.example.com/api/bots")!

    func testSendsTheGatewaySessionOnly() {
        let header = GatewayCookies.header(for: url, from: [
            cookie("bot_session", "s1", domain: "bot.example.com", secure: true),
            cookie("other", "x", domain: "evil.example.com"),
            cookie("sibling", "x", domain: "example.com"),
        ])
        XCTAssertEqual(header, "bot_session=s1")
    }

    func testDomainCookiesMatchSubdomains() {
        let header = GatewayCookies.header(for: url, from: [cookie("CF_Authorization", "jwt", domain: ".example.com")])
        XCTAssertEqual(header, "CF_Authorization=jwt")
        XCTAssertNil(GatewayCookies.header(for: URL(string: "https://notexample.com/")!, from: [cookie("a", "1", domain: ".example.com")]))
    }

    func testSecureCookiesNeverGoOverHttp() {
        let http = URL(string: "http://127.0.0.1:3780/api/bots")!
        XCTAssertNil(GatewayCookies.header(for: http, from: [cookie("bot_session", "s", domain: "127.0.0.1", secure: true)]))
        XCTAssertEqual(GatewayCookies.header(for: http, from: [cookie("bot_session", "s", domain: "127.0.0.1")]), "bot_session=s")
    }

    func testExpiredCookiesAreSkipped() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let header = GatewayCookies.header(for: url, from: [
            cookie("old", "1", domain: "bot.example.com", expires: now.addingTimeInterval(-1)),
            cookie("fresh", "2", domain: "bot.example.com", expires: now.addingTimeInterval(60)),
        ], now: now)
        XCTAssertEqual(header, "fresh=2")
    }

    func testPathMatching() {
        XCTAssertTrue(GatewayCookies.pathMatches(path: "/api/bots", cookiePath: "/"))
        XCTAssertTrue(GatewayCookies.pathMatches(path: "/api/bots", cookiePath: "/api"))
        XCTAssertTrue(GatewayCookies.pathMatches(path: "/api/bots", cookiePath: "/api/"))
        XCTAssertFalse(GatewayCookies.pathMatches(path: "/apix", cookiePath: "/api"))
        XCTAssertFalse(GatewayCookies.pathMatches(path: "/", cookiePath: "/api"))
    }

    func testLongerPathsFirstAndNoneIsNil() {
        let header = GatewayCookies.header(for: url, from: [
            cookie("a", "root", domain: "bot.example.com"),
            cookie("b", "api", domain: "bot.example.com", path: "/api"),
        ])
        XCTAssertEqual(header, "b=api; a=root")
        XCTAssertNil(GatewayCookies.header(for: url, from: []))
    }
}
