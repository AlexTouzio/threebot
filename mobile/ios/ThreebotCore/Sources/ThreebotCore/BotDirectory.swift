import Foundation

/// One Bot from `GET /api/bots`, with the fields the quick switcher uses. The gateway sends many more
/// (see `Bot` in server/main-bot.mts); they are ignored, and the optional ones default as the gateway does.
public struct BotSummary: Identifiable, Hashable, Sendable, Decodable {
    public let slug: String
    public let name: String
    public let label: String
    public let hidden: Bool
    public let pinned: Bool
    public let primary: Bool

    public var id: String { slug }

    public init(slug: String, name: String, label: String = "", hidden: Bool = false, pinned: Bool = false, primary: Bool = false) {
        self.slug = slug
        self.name = name
        self.label = label
        self.hidden = hidden
        self.pinned = pinned
        self.primary = primary
    }

    private enum CodingKeys: String, CodingKey { case slug, name, label, hidden, pinned, primary }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        slug = try container.decode(String.self, forKey: .slug)
        let decodedName = (try? container.decodeIfPresent(String.self, forKey: .name)) ?? nil
        name = decodedName.flatMap { $0.trimmingCharacters(in: .whitespaces).isEmpty ? nil : $0 } ?? slug
        label = ((try? container.decodeIfPresent(String.self, forKey: .label)) ?? nil) ?? ""
        hidden = ((try? container.decodeIfPresent(Bool.self, forKey: .hidden)) ?? nil) ?? false
        pinned = ((try? container.decodeIfPresent(Bool.self, forKey: .pinned)) ?? nil) ?? false
        primary = ((try? container.decodeIfPresent(Bool.self, forKey: .primary)) ?? nil) ?? false
    }

    /// The first letter of the name, for a placeholder avatar.
    public var initial: String {
        name.first.map { String($0).uppercased() } ?? "?"
    }
}

public enum BotDirectory {
    public enum DecodingProblem: Error, Equatable { case notABotList }

    /// Reads `{ "bots": [...] }`. One malformed entry, or one whose slug the app cannot link to, is
    /// skipped rather than losing the whole list; a body that is not a Bot list throws.
    public static func decode(_ data: Data) throws -> [BotSummary] {
        struct Lenient: Decodable {
            let bot: BotSummary?
            init(from decoder: Decoder) throws { bot = try? BotSummary(from: decoder) }
        }
        struct Envelope: Decodable { let bots: [Lenient] }
        guard let envelope = try? JSONDecoder().decode(Envelope.self, from: data) else { throw DecodingProblem.notABotList }
        var seen = Set<String>()
        return envelope.bots.compactMap(\.bot).filter { BotLink.isShareable($0.slug) && seen.insert($0.slug).inserted }
    }

    /// The order the switcher shows: the main Bot, then pinned Bots, then the rest, each group in the
    /// gateway's order. Hidden Bots are left out unless asked for.
    public static func quickSwitchOrder(_ bots: [BotSummary], includeHidden: Bool = false) -> [BotSummary] {
        let shown = includeHidden ? bots : bots.filter { !$0.hidden }
        let rank: (BotSummary) -> Int = { $0.primary ? 0 : $0.pinned ? 1 : 2 }
        return shown.enumerated()
            .sorted { (rank($0.element), $0.offset) < (rank($1.element), $1.offset) }
            .map(\.element)
    }

    /// Bots whose name, label or slug contains every word of `query`, ignoring case and accents.
    /// Hidden Bots match a search, so one can still be reached from the switcher.
    public static func search(_ bots: [BotSummary], query: String) -> [BotSummary] {
        let words = query.split(whereSeparator: \.isWhitespace).map { fold(String($0)) }
        guard !words.isEmpty else { return quickSwitchOrder(bots) }
        return quickSwitchOrder(bots, includeHidden: true).filter { bot in
            let text = fold("\(bot.name) \(bot.label) \(bot.slug)")
            return words.allSatisfy { text.contains($0) }
        }
    }

    private static func fold(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
    }
}
