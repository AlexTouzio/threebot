import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The few gateway requests the app makes itself. Everything else is the web page's job.
///
/// The session keeps no cookies and follows no redirects: the page's `Cookie` header is passed in for
/// each request, and a redirect must never carry it to another host. A redirect from a signed-in route
/// means the session is gone (Cloudflare Access sends one to its sign-in page).
public final class GatewayClient: @unchecked Sendable {
    public enum Failure: Error, Equatable, Sendable {
        /// The gateway wants the page to sign in first.
        case signedOut
        /// Something answered, but not a Threebot gateway.
        case notThreebot
        case http(Int)
        /// No answer: offline, wrong address, TLS failure, timeout.
        case unreachable(String)

        public var message: String {
            switch self {
            case .signedOut: return "Sign in on the Threebot page first."
            case .notThreebot: return "That address answered, but it is not a Threebot gateway."
            case .http(let status): return "The gateway answered with HTTP \(status)."
            case .unreachable(let reason): return "Could not reach the gateway. \(reason)"
            }
        }
    }

    /// What `/api/session` (the gateway's public sign-in check) says.
    public enum Probe: Equatable, Sendable {
        case threebot(authenticated: Bool)
        /// Cloudflare Access stands in front; the page signs in through it.
        case accessProtected
    }

    public let origin: GatewayOrigin
    private let session: URLSession

    public init(origin: GatewayOrigin, configuration: URLSessionConfiguration = .ephemeral) {
        self.origin = origin
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 15
        session = URLSession(configuration: configuration, delegate: RedirectRefuser(), delegateQueue: nil)
    }

    deinit { session.finishTasksAndInvalidate() }

    /// Checks that the origin is a Threebot gateway before the app saves it.
    public func probe() async throws -> Probe {
        let (data, response) = try await get("/api/session", cookieHeader: nil, accept: "application/json")
        if (300..<400).contains(response.statusCode),
           let location = response.value(forHTTPHeaderField: "Location"),
           let target = URL(string: location, relativeTo: origin.url)?.absoluteURL,
           WebPolicy(origin: origin).isSignInPage(target) {
            return .accessProtected
        }
        struct Session: Decodable { let authenticated: Bool }
        guard response.statusCode == 200, let body = try? JSONDecoder().decode(Session.self, from: data) else {
            throw Failure.notThreebot
        }
        return .threebot(authenticated: body.authenticated)
    }

    /// `GET /api/bots`, signed in as the page is.
    public func bots(cookieHeader: String?) async throws -> [BotSummary] {
        let (data, response) = try await get("/api/bots", cookieHeader: cookieHeader, accept: "application/json")
        try check(response)
        do { return try BotDirectory.decode(data) } catch { throw Failure.notThreebot }
    }

    /// A Bot's avatar PNG (`/api/bots/<slug>/avatar.png`).
    public func avatar(slug: String, cookieHeader: String?) async throws -> Data {
        guard BotLink.isShareable(slug), let encoded = slug.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_"))) else {
            throw Failure.http(404)
        }
        let (data, response) = try await get("/api/bots/\(encoded)/avatar.png", cookieHeader: cookieHeader, accept: "image/png")
        try check(response)
        return data
    }

    private func check(_ response: HTTPURLResponse) throws {
        switch response.statusCode {
        case 200..<300: return
        case 300..<400, 401, 403: throw Failure.signedOut
        default: throw Failure.http(response.statusCode)
        }
    }

    private func get(_ path: String, cookieHeader: String?, accept: String) async throws -> (Data, HTTPURLResponse) {
        guard let url = URL(string: path, relativeTo: origin.url)?.absoluteURL, origin.matches(url) else { throw Failure.notThreebot }
        var request = URLRequest(url: url)
        request.setValue(accept, forHTTPHeaderField: "Accept")
        if let cookieHeader, !cookieHeader.isEmpty { request.setValue(cookieHeader, forHTTPHeaderField: "Cookie") }
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await withCheckedThrowingContinuation { continuation in
                session.dataTask(with: request) { data, response, error in
                    if let error { continuation.resume(throwing: error) }
                    else if let response { continuation.resume(returning: (data ?? Data(), response)) }
                    else { continuation.resume(throwing: URLError(.badServerResponse)) }
                }.resume()
            }
        } catch {
            throw Failure.unreachable(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else { throw Failure.notThreebot }
        return (data, http)
    }
}

/// Hands every redirect back as the response itself.
private final class RedirectRefuser: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
