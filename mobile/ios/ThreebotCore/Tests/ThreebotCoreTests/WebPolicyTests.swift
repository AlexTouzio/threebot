import XCTest
@testable import ThreebotCore

final class WebPolicyTests: XCTestCase {
    private let policy = WebPolicy(origin: try! GatewayOrigin.parse("https://bot.example.com", allowInsecureLoopback: false))

    private func decide(_ url: String, mainFrame: Bool = true, newWindow: Bool = false, tapped: Bool = false) -> NavigationDecision {
        policy.decide(WebNavigation(url: URL(string: url)!, isMainFrame: mainFrame, opensNewWindow: newWindow, userInitiated: tapped))
    }

    func testGatewayPagesLoadInTheApp() {
        XCTAssertEqual(decide("https://bot.example.com/"), .allow)
        XCTAssertEqual(decide("https://bot.example.com/?bot=scout"), .allow)
        XCTAssertEqual(decide("https://bot.example.com/login", tapped: true), .allow)
    }

    func testGatewayNewWindowsStayInTheApp() {
        XCTAssertEqual(decide("https://bot.example.com/?bot=scout", newWindow: true), .loadInMainView)
        XCTAssertEqual(decide("https://bot.example.com", newWindow: true), .loadInMainView)
        XCTAssertEqual(decide("https://bot.example.com/t3/files/report.pdf", newWindow: true), .openDocument)
        // Files and pages that aren't the app never replace it: there would be no way back.
        XCTAssertEqual(decide("https://bot.example.com/api/file-snapshots/ab12/report.zip", newWindow: true), .openDocument)
        XCTAssertEqual(decide("https://bot.example.com/welcome/docs/", newWindow: true), .openDocument)
    }

    func testGatewayBlobs() {
        XCTAssertEqual(decide("blob:https://bot.example.com/2b7c"), .allow)
        XCTAssertEqual(decide("blob:https://bot.example.com/2b7c", newWindow: true), .openDocument)
        XCTAssertEqual(decide("blob:https://evil.example.com/2b7c"), .cancel)
    }

    func testCloudflareAccessSignInLoadsInTheApp() {
        XCTAssertEqual(decide("https://team.cloudflareaccess.com/cdn-cgi/access/login"), .allow)
        XCTAssertEqual(decide("https://team.cloudflareaccess.com/x", newWindow: true), .loadInMainView)
        XCTAssertEqual(decide("https://cloudflareaccess.com.evil.com/"), .cancel)
        XCTAssertEqual(decide("http://team.cloudflareaccess.com/"), .cancel)
    }

    func testIdentityProviderPagesStayInTheAppDuringSignIn() {
        let idp = URL(string: "https://github.com/login/oauth/authorize?client_id=x")!
        XCTAssertEqual(policy.decide(WebNavigation(url: idp, userInitiated: true, inSignInFlow: true)), .allow)
        XCTAssertEqual(policy.decide(WebNavigation(url: idp, userInitiated: false, inSignInFlow: true)), .allow)
        XCTAssertEqual(policy.decideResponse(url: idp, userInitiated: false, inSignInFlow: true), .allow)
        // Only https pages in the main frame; new windows and other schemes keep the usual rules.
        XCTAssertEqual(policy.decide(WebNavigation(url: URL(string: "http://idp.example/")!, inSignInFlow: true)), .cancel)
        XCTAssertEqual(policy.decide(WebNavigation(url: idp, opensNewWindow: true, inSignInFlow: true)), .openExternally)
        XCTAssertEqual(policy.decide(WebNavigation(url: URL(string: "javascript:alert(1)")!, inSignInFlow: true)), .cancel)
        // Outside a sign-in, the same page leaves the app.
        XCTAssertEqual(policy.decide(WebNavigation(url: idp, userInitiated: true)), .openExternally)
    }

    func testExternalLinksLeaveTheAppOnlyWhenTapped() {
        XCTAssertEqual(decide("https://example.org/docs", tapped: true), .openExternally)
        XCTAssertEqual(decide("https://example.org/docs", newWindow: true), .openExternally)
        XCTAssertEqual(decide("mailto:me@example.org", tapped: true), .openExternally)
        XCTAssertEqual(decide("tel:+15551234", tapped: true), .openExternally)
        // A script or redirect sending the page away is stopped.
        XCTAssertEqual(decide("https://example.org/phish"), .cancel)
        XCTAssertEqual(decide("mailto:me@example.org"), .cancel)
    }

    func testDangerousSchemesNeverLoad() {
        XCTAssertEqual(decide("javascript:alert(1)", tapped: true), .cancel)
        XCTAssertEqual(decide("file:///private/var/mobile", tapped: true), .cancel)
        XCTAssertEqual(decide("data:text/html,<script>1</script>", tapped: true), .cancel)
        XCTAssertEqual(decide("itms-services://?action=download-manifest", tapped: true), .cancel)
        XCTAssertEqual(decide("about:config"), .cancel)
    }

    func testFramesInsideThePage() {
        XCTAssertEqual(decide("about:srcdoc", mainFrame: false), .allow)
        XCTAssertEqual(decide("about:blank", mainFrame: false), .allow)
        XCTAssertEqual(decide("data:text/html,<p>preview</p>", mainFrame: false), .allow)
        XCTAssertEqual(decide("https://www.youtube-nocookie.com/embed/x", mainFrame: false), .allow)
        XCTAssertEqual(decide("customscheme://x", mainFrame: false), .cancel)
    }

    func testResponsesMustStayOnTheGateway() {
        XCTAssertEqual(policy.decideResponse(url: URL(string: "https://bot.example.com/")!, userInitiated: false), .allow)
        XCTAssertEqual(policy.decideResponse(url: URL(string: "https://team.cloudflareaccess.com/login")!, userInitiated: false), .allow)
        XCTAssertEqual(policy.decideResponse(url: URL(string: "https://elsewhere.example/")!, userInitiated: false), .cancel)
        XCTAssertEqual(policy.decideResponse(url: URL(string: "https://elsewhere.example/")!, userInitiated: true), .openExternally)
    }

    func testCameraAndMicrophoneOnlyForTheGatewayPage() {
        XCTAssertEqual(policy.mediaCapture(.microphone, scheme: "https", host: "bot.example.com", port: 0, isMainFrame: true), .grant)
        XCTAssertEqual(policy.mediaCapture(.camera, scheme: "https", host: "bot.example.com", port: 0, isMainFrame: true), .prompt)
        XCTAssertEqual(policy.mediaCapture(.cameraAndMicrophone, scheme: "https", host: "bot.example.com", port: 443, isMainFrame: true), .prompt)
        XCTAssertEqual(policy.mediaCapture(.microphone, scheme: "https", host: "bot.example.com", port: 0, isMainFrame: false), .deny)
        XCTAssertEqual(policy.mediaCapture(.microphone, scheme: "https", host: "evil.example.com", port: 0, isMainFrame: true), .deny)
        XCTAssertEqual(policy.mediaCapture(.microphone, scheme: "http", host: "bot.example.com", port: 0, isMainFrame: true), .deny)
    }

    func testDialogsOnlyForTheGatewayPage() {
        XCTAssertTrue(policy.allowsDialogs(scheme: "https", host: "bot.example.com", port: 0, isMainFrame: true))
        XCTAssertFalse(policy.allowsDialogs(scheme: "https", host: "bot.example.com", port: 0, isMainFrame: false))
        XCTAssertFalse(policy.allowsDialogs(scheme: "https", host: "team.cloudflareaccess.com", port: 0, isMainFrame: true))
    }
}
