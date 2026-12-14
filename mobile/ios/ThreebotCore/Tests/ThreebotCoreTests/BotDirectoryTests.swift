import XCTest
@testable import ThreebotCore

/// The `GET /api/bots` contract: `{ bots: Bot[] }` with `Bot` as in server/main-bot.mts.
final class BotDirectoryTests: XCTestCase {
    /// A trimmed response shaped like the gateway's, extra fields included.
    private let gatewayResponse = """
    {
      "bots": [
        { "slug": "scout", "workspaceRoot": "/home/me/Bots/scout", "name": "Scout", "label": "Research", "shape": "ball",
          "color": "teal", "section": null, "pinned": false, "hidden": false, "primary": false, "creator": false,
          "notifications": true, "projectId": "p1", "mainThreadId": "t1", "createdAt": "2026-01-01T00:00:00.000Z",
          "adopted": false, "environmentId": "local", "dataDir": "/home/me/Bots/scout", "model": { "provider": "x" } },
        { "slug": "atlas", "name": "Atlas", "label": "", "hidden": false, "pinned": true, "primary": false },
        { "slug": "home", "name": "Home", "label": "Main", "hidden": false, "pinned": false, "primary": true },
        { "slug": "ghost", "name": "Ghost", "label": "", "hidden": true, "pinned": false, "primary": false },
        { "slug": "café", "name": "Bad slug" },
        { "name": "No slug" },
        { "slug": "scout", "name": "Duplicate" },
        { "slug": "quiet", "name": "  " }
      ]
    }
    """

    func testDecodesTheGatewayShapeAndSkipsBadEntries() throws {
        let bots = try BotDirectory.decode(Data(gatewayResponse.utf8))
        XCTAssertEqual(bots.map(\.slug), ["scout", "atlas", "home", "ghost", "quiet"])
        XCTAssertEqual(bots[0], BotSummary(slug: "scout", name: "Scout", label: "Research"))
        XCTAssertTrue(bots[3].hidden)
        // A blank name shows the slug, as nothing else would identify the Bot.
        XCTAssertEqual(bots[4].name, "quiet")
        XCTAssertEqual(bots[4].initial, "Q")
    }

    func testMissingOptionalFieldsTakeTheGatewayDefaults() throws {
        let bots = try BotDirectory.decode(Data(#"{"bots":[{"slug":"min"}]}"#.utf8))
        XCTAssertEqual(bots, [BotSummary(slug: "min", name: "min")])
    }

    func testWrongTypesInOptionalFieldsDoNotDropTheBot() throws {
        let bots = try BotDirectory.decode(Data(#"{"bots":[{"slug":"odd","name":7,"hidden":"yes","label":null}]}"#.utf8))
        XCTAssertEqual(bots, [BotSummary(slug: "odd", name: "odd")])
    }

    func testRejectsBodiesThatAreNotABotList() {
        XCTAssertThrowsError(try BotDirectory.decode(Data("<html>sign in</html>".utf8)))
        XCTAssertThrowsError(try BotDirectory.decode(Data(#"{"error":"Unauthorized"}"#.utf8)))
        XCTAssertThrowsError(try BotDirectory.decode(Data(#"[{"slug":"a"}]"#.utf8)))
    }

    func testQuickSwitchOrder() throws {
        let bots = try BotDirectory.decode(Data(gatewayResponse.utf8))
        XCTAssertEqual(BotDirectory.quickSwitchOrder(bots).map(\.slug), ["home", "atlas", "scout", "quiet"])
        XCTAssertEqual(BotDirectory.quickSwitchOrder(bots, includeHidden: true).map(\.slug), ["home", "atlas", "scout", "ghost", "quiet"])
    }

    func testSearchMatchesNameLabelAndSlugAndFindsHiddenBots() throws {
        let bots = try BotDirectory.decode(Data(gatewayResponse.utf8))
        XCTAssertEqual(BotDirectory.search(bots, query: "").map(\.slug), ["home", "atlas", "scout", "quiet"])
        XCTAssertEqual(BotDirectory.search(bots, query: "RESEARCH").map(\.slug), ["scout"])
        XCTAssertEqual(BotDirectory.search(bots, query: "gho").map(\.slug), ["ghost"])
        XCTAssertEqual(BotDirectory.search(bots, query: "main home").map(\.slug), ["home"])
        XCTAssertEqual(BotDirectory.search([BotSummary(slug: "a", name: "Zoë")], query: "zoe").map(\.slug), ["a"])
        XCTAssertTrue(BotDirectory.search(bots, query: "nothing").isEmpty)
    }
}
