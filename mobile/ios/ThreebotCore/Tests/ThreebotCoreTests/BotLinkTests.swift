import XCTest
@testable import ThreebotCore

final class BotLinkTests: XCTestCase {
    private let origin = try! GatewayOrigin.parse("https://bot.example.com", allowInsecureLoopback: false)

    func testReferencesFollowTheWebPattern() {
        // shared/deep-link.mts: /^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/
        XCTAssertTrue(BotLink.isValidReference("scout"))
        XCTAssertTrue(BotLink.isValidReference("Scout_2-b"))
        XCTAssertTrue(BotLink.isValidReference("archived:thread-1"))
        XCTAssertTrue(BotLink.isValidReference(String(repeating: "a", count: 200)))
        XCTAssertFalse(BotLink.isValidReference(String(repeating: "a", count: 201)))
        XCTAssertFalse(BotLink.isValidReference(""))
        XCTAssertFalse(BotLink.isValidReference("-scout"))
        XCTAssertFalse(BotLink.isValidReference("scout/../x"))
        XCTAssertFalse(BotLink.isValidReference("scout bot"))
        XCTAssertFalse(BotLink.isValidReference("scöut"))
        XCTAssertFalse(BotLink.isValidReference("scout?x=1"))
    }

    func testLinkEncodesLikeEncodeURIComponent() {
        XCTAssertEqual(BotLink.url(for: "scout", on: origin)?.absoluteString, "https://bot.example.com/?bot=scout")
        XCTAssertEqual(BotLink.url(for: "archived:t-1", on: origin)?.absoluteString, "https://bot.example.com/?bot=archived%3At-1")
        XCTAssertNil(BotLink.url(for: "bad slug", on: origin))
    }

    func testLinkKeepsTheGatewayPort() throws {
        let local = try GatewayOrigin.parse("http://127.0.0.1:3780", allowInsecureLoopback: true)
        XCTAssertEqual(BotLink.url(for: "scout", on: local)?.absoluteString, "http://127.0.0.1:3780/?bot=scout")
    }

    func testCurrentBotComesFromTheGatewayPageOnly() {
        XCTAssertEqual(BotLink.botReference(in: URL(string: "https://bot.example.com/?bot=scout&thread=t1"), on: origin), "scout")
        XCTAssertEqual(BotLink.botReference(in: URL(string: "https://bot.example.com/?bot=archived%3At-1"), on: origin), "archived:t-1")
        XCTAssertNil(BotLink.botReference(in: URL(string: "https://bot.example.com/?page=map"), on: origin))
        XCTAssertNil(BotLink.botReference(in: URL(string: "https://evil.example.com/?bot=scout"), on: origin))
        XCTAssertNil(BotLink.botReference(in: URL(string: "https://bot.example.com/?bot=%3Cscript%3E"), on: origin))
        XCTAssertNil(BotLink.botReference(in: nil, on: origin))
    }

    func testShareLinkIsTheBotOnlyAndNeverArchived() {
        XCTAssertEqual(BotLink.shareURL(forPage: URL(string: "https://bot.example.com/?bot=scout&thread=t1"), on: origin)?.absoluteString,
                       "https://bot.example.com/?bot=scout")
        XCTAssertNil(BotLink.shareURL(forPage: URL(string: "https://bot.example.com/?bot=archived%3At-1"), on: origin))
        XCTAssertNil(BotLink.shareURL(forPage: URL(string: "https://bot.example.com/"), on: origin))
    }

    func testAppLinks() {
        XCTAssertEqual(BotLink.target(forAppURL: URL(string: "threebot://open?bot=scout")!, on: origin)?.absoluteString,
                       "https://bot.example.com/?bot=scout")
        XCTAssertEqual(BotLink.target(forAppURL: URL(string: "threebot://open")!, on: origin)?.absoluteString,
                       "https://bot.example.com/")
        XCTAssertNil(BotLink.target(forAppURL: URL(string: "threebot://open?bot=..%2F..")!, on: origin))
        XCTAssertNil(BotLink.target(forAppURL: URL(string: "threebot://settings")!, on: origin))
        XCTAssertNil(BotLink.target(forAppURL: URL(string: "threebot://open/https://evil.example.com")!, on: origin))
        XCTAssertNil(BotLink.target(forAppURL: URL(string: "https://open?bot=scout")!, on: origin))
    }
}
