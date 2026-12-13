import SwiftUI
import ThreebotCore
import UIKit
import WebKit

/// The Bot list for the native switcher: `GET /api/bots`, signed in with the page's own cookies.
@MainActor @Observable
final class BotSwitcher {
    enum State: Equatable {
        case idle, loading, loaded
        case signedOut
        case failed(String)
    }

    private(set) var bots: [BotSummary] = []
    private(set) var state: State = .idle
    private(set) var avatars: [String: UIImage] = [:]

    private let client: GatewayClient
    private let cookieStore: WKHTTPCookieStore
    @ObservationIgnored private var avatarRequests: Set<String> = []

    init(origin: GatewayOrigin, cookieStore: WKHTTPCookieStore) {
        client = GatewayClient(origin: origin)
        self.cookieStore = cookieStore
    }

    func refresh() async {
        if bots.isEmpty { state = .loading }
        do {
            bots = try await client.bots(cookieHeader: await cookieHeader(for: "/api/bots"))
            state = .loaded
        } catch let failure as GatewayClient.Failure {
            if failure == .signedOut { bots = [] }
            state = failure == .signedOut ? .signedOut : .failed(failure.message)
        } catch {
            state = .failed(error.localizedDescription)
        }
    }

    func loadAvatar(for slug: String) async {
        guard avatars[slug] == nil, avatarRequests.insert(slug).inserted else { return }
        defer { avatarRequests.remove(slug) }
        guard let data = try? await client.avatar(slug: slug, cookieHeader: await cookieHeader(for: "/api/bots/")),
              let image = UIImage(data: data) else { return }
        avatars[slug] = image
    }

    func name(of slug: String) -> String? { bots.first { $0.slug == slug }?.name }

    private func cookieHeader(for path: String) async -> String? {
        guard let url = URL(string: path, relativeTo: client.origin.url)?.absoluteURL else { return nil }
        return GatewayCookies.header(for: url, from: await cookieStore.allCookies())
    }
}
