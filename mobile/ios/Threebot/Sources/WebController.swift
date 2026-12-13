import SwiftUI
import ThreebotCore
import UIKit
import WebKit

/// Owns the web view that shows the Threebot page, and answers WebKit for it: what may load
/// (`WebPolicy`), new windows, camera and microphone, JavaScript dialogs, downloads and failures.
///
/// The page gets no script message handler and no injected script: nothing it runs can reach native
/// code. The app reads the page's address and theme colour, and loads URLs into it.
@MainActor @Observable
final class WebController: NSObject {
    struct Document: Identifiable { let id = UUID(); let request: URLRequest }
    struct SavedFile: Identifiable { let id = UUID(); let url: URL }

    let origin: GatewayOrigin
    let policy: WebPolicy
    let bots: BotSwitcher
    let webView: WKWebView

    private(set) var pageURL: URL?
    /// Whether the page's theme colour is dark; nil until it sets one.
    private(set) var pageIsDark: Bool?
    /// Why the page could not load, while it can't.
    private(set) var failure: String?
    /// A gateway file opened in its own sheet (Open original file).
    var document: Document?
    /// A finished download, offered through the share sheet (Save to Files, Photos, other apps).
    var savedFile: SavedFile?
    var notice: String?

    @ObservationIgnored private var observations: [NSKeyValueObservation] = []
    @ObservationIgnored private var popups: [ObjectIdentifier: WKWebView] = [:]
    @ObservationIgnored private var downloads: [ObjectIdentifier: URL] = [:]
    /// The person tapped a link or sent a form; the page's next navigations may leave the app.
    @ObservationIgnored private var userNavigation = false
    /// The page went to Cloudflare Access's sign-in and has not come back to the gateway yet.
    @ObservationIgnored private var signingIn = false

    init(origin: GatewayOrigin) {
        self.origin = origin
        policy = WebPolicy(origin: origin)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.allowsInlineMediaPlayback = true
        // Voice replies play without a second tap.
        configuration.mediaTypesRequiringUserActionForPlayback = []
        // Popups (Connect Apps) need a tap, as in Safari.
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        configuration.applicationNameForUserAgent = "\(configuration.applicationNameForUserAgent ?? "Mobile/15E148") ThreebotiOS/\(version)"
        webView = WKWebView(frame: .zero, configuration: configuration)
        bots = BotSwitcher(origin: origin, cookieStore: configuration.websiteDataStore.httpCookieStore)
        super.init()

        webView.navigationDelegate = self
        webView.uiDelegate = self
        // The page draws its own back swipe from the left edge (web/src/lib/useEdgeSwipe.ts).
        webView.allowsBackForwardNavigationGestures = false
        // The page pads itself with env(safe-area-inset-*) (viewport-fit=cover); a scroll inset would double it.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.isOpaque = false
        webView.backgroundColor = .systemBackground
        webView.underPageBackgroundColor = .systemBackground
        #if DEBUG
        webView.isInspectable = true
        #endif
        observations = [
            webView.observe(\.url, options: [.initial, .new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.pageURL = view.url }
            },
            webView.observe(\.themeColor, options: [.initial, .new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.themeColorChanged(view.themeColor) }
            },
        ]
        webView.load(URLRequest(url: origin.url))
    }

    /// The Bot the page shows, as its link to share.
    var shareURL: URL? { BotLink.shareURL(forPage: pageURL, on: origin) }
    var currentBot: String? { BotLink.botReference(in: pageURL, on: origin) }

    func load(_ url: URL) {
        guard origin.matches(url) else { return }
        failure = nil
        webView.load(URLRequest(url: url))
    }

    func open(bot slug: String) {
        if let url = BotLink.url(for: slug, on: origin) { load(url) }
    }

    func reload() {
        failure = nil
        if webView.url == nil { webView.load(URLRequest(url: origin.url)) } else { webView.reload() }
    }

    func retry() {
        failure = nil
        webView.load(URLRequest(url: pageURL.flatMap { origin.matches($0) ? $0 : nil } ?? origin.url))
    }

    private func themeColorChanged(_ color: UIColor?) {
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        guard let color, color.getRed(&red, green: &green, blue: &blue, alpha: &alpha), alpha > 0 else { return }
        let dark = ThemeTone.isDark(red: red, green: green, blue: blue)
        pageIsDark = dark
        let background = dark ? UIColor.black : UIColor.white
        webView.backgroundColor = background
        webView.underPageBackgroundColor = background
    }

    /// Hands a page a new window's destination, as `WebPolicy` decided.
    private func route(_ decision: NavigationDecision, request: URLRequest) {
        switch decision {
        case .loadInMainView: webView.load(request)
        case .openDocument: document = Document(request: request)
        case .openExternally:
            if let url = request.url { UIApplication.shared.open(url) }
            userNavigation = false
        case .allow, .cancel: break
        }
    }

    private func closePopup(_ view: WKWebView) {
        guard popups.removeValue(forKey: ObjectIdentifier(view)) != nil else { return }
        view.stopLoading()
        view.navigationDelegate = nil
        view.uiDelegate = nil
        view.removeFromSuperview()
    }

    private func closeIdlePopups() {
        for popup in popups.values where !popup.isLoading { closePopup(popup) }
    }

    private var presenter: UIViewController? {
        var top = webView.window?.rootViewController
        while let presented = top?.presentedViewController, !presented.isBeingDismissed { top = presented }
        return top
    }

    private func allowsDialogs(_ frame: WKFrameInfo, in view: WKWebView) -> Bool {
        let origin = frame.securityOrigin
        return view === webView && presenter != nil
            && policy.allowsDialogs(scheme: origin.protocol, host: origin.host, port: origin.port, isMainFrame: frame.isMainFrame)
    }
}

extension WebController: WKNavigationDelegate {
    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        let popup = popups[ObjectIdentifier(view)] != nil
        let mainFrame = action.targetFrame?.isMainFrame ?? true
        let tapped = action.navigationType == .linkActivated || action.navigationType == .formSubmitted
        if view === webView && mainFrame && tapped { userNavigation = true }
        // A popup starts blank, and the page then sends it where it should go.
        if popup && url.absoluteString == "about:blank" { decisionHandler(.allow); return }

        if view === webView && mainFrame && policy.isSignInPage(url) { signingIn = true }
        let navigation = WebNavigation(url: url, isMainFrame: mainFrame, opensNewWindow: popup || action.targetFrame == nil,
                                       userInitiated: tapped || userNavigation, inSignInFlow: view === webView && signingIn)
        let decision = policy.decide(navigation)
        if decision == .allow {
            decisionHandler(action.shouldPerformDownload ? .download : .allow)
        } else if decision == .openDocument && url.scheme == "blob" {
            // A file the page made only exists in its own web view: save it from there. A popup
            // carrying it closes when the download ends.
            decisionHandler(.download)
        } else {
            decisionHandler(.cancel)
            route(decision, request: action.request)
            if popup { closePopup(view) }
        }
    }

    func webView(_ view: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if response.isForMainFrame, let url = response.response.url {
            if view === webView {
                if origin.matches(url) { signingIn = false } else if policy.isSignInPage(url) { signingIn = true }
            }
            let decision = policy.decideResponse(url: url, userInitiated: userNavigation, inSignInFlow: view === webView && signingIn)
            guard decision == .allow else {
                decisionHandler(.cancel)
                if decision == .openExternally { UIApplication.shared.open(url) }
                userNavigation = false
                if view !== webView { closePopup(view) }
                return
            }
        }
        decisionHandler(response.isForMainFrame && DownloadFiles.shouldDownload(response) ? .download : .allow)
    }

    func webView(_ view: WKWebView, didCommit navigation: WKNavigation!) {
        if view === webView { failure = nil }
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        if view === webView { userNavigation = false }
    }

    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(view, error) }
    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(view, error) }

    private func failed(_ view: WKWebView, _ error: Error) {
        guard view === webView else { closePopup(view); return }
        userNavigation = false
        let failure = error as NSError
        // Cancelled loads, and loads turned into downloads or refused by policy, are not failures.
        if failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled { return }
        if failure.domain == "WebKitErrorDomain" && [102, 204].contains(failure.code) { return }
        self.failure = failure.localizedDescription
    }

    /// iOS may end the page's process under memory pressure, which leaves a blank view: load it again.
    func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
        if view === webView { retry() } else { closePopup(view) }
    }

    func webView(_ view: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ view: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }
}

extension WebController: WKUIDelegate {
    func webView(_ view: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard action.targetFrame == nil else { return nil }
        // `window.open("", "_blank")` (reserve a tab, fill it in after an await) may arrive with no URL at all.
        guard let url = action.request.url, !url.absoluteString.isEmpty, url.absoluteString != "about:blank", url.scheme != "blob" else {
            // The page fills the window in after opening it, or opens a file it made, which only its own
            // process can read. Keep the window hidden and let its first navigation decide.
            let child = WKWebView(frame: .zero, configuration: configuration)
            child.navigationDelegate = self
            child.uiDelegate = self
            child.isHidden = true
            webView.addSubview(child)
            popups[ObjectIdentifier(child)] = child
            return child
        }
        let decision = policy.decide(WebNavigation(url: url, isMainFrame: true, opensNewWindow: true, userInitiated: true))
        route(decision == .allow ? .loadInMainView : decision, request: action.request)
        return nil
    }

    func webViewDidClose(_ view: WKWebView) { closePopup(view) }

    func webView(_ view: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        let kind: MediaCaptureKind
        switch type {
        case .camera: kind = .camera
        case .microphone: kind = .microphone
        case .cameraAndMicrophone: kind = .cameraAndMicrophone
        @unknown default: decisionHandler(.deny); return
        }
        let allowed = view === webView ? policy.mediaCapture(kind, scheme: origin.protocol, host: origin.host, port: origin.port, isMainFrame: frame.isMainFrame) : .deny
        switch allowed {
        case .grant: decisionHandler(.grant)
        case .prompt: decisionHandler(.prompt)
        case .deny: decisionHandler(.deny)
        }
    }

    func webView(_ view: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping () -> Void) {
        guard allowsDialogs(frame, in: view), let presenter else { completionHandler(); return }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        presenter.present(alert, animated: true)
    }

    // Memory's Forget asks with confirm(); WebKit answers false unless the app shows it.
    func webView(_ view: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        guard allowsDialogs(frame, in: view), let presenter else { completionHandler(false); return }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        presenter.present(alert, animated: true)
    }

    // The sidebar names a new section with prompt().
    func webView(_ view: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        guard allowsDialogs(frame, in: view), let presenter else { completionHandler(nil); return }
        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in completionHandler(alert?.textFields?.first?.text ?? "") })
        presenter.present(alert, animated: true)
    }
}

extension WebController: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        let destination: URL
        do {
            destination = try DownloadFiles.destination(suggestedFilename: suggestedFilename)
        } catch {
            notice = "Could not save the download. \(error.localizedDescription)"
            completionHandler(nil)
            return
        }
        downloads[ObjectIdentifier(download)] = destination
        completionHandler(destination)
    }

    func downloadDidFinish(_ download: WKDownload) {
        closeIdlePopups()
        guard let file = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        savedFile = SavedFile(url: file)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        closeIdlePopups()
        if let file = downloads.removeValue(forKey: ObjectIdentifier(download)) { DownloadFiles.discard(file) }
        guard !DownloadFiles.isCancellation(error) else { return }
        notice = "Download failed. \(error.localizedDescription)"
    }
}
