// swift-tools-version: 5.9
// The app's rules with no UI: which gateway it may open, Bot links, the Bot list contract, what the
// web view may load, and the gateway client. Foundation only, so `swift test` runs on a Mac without
// a simulator (and on Linux).
import PackageDescription

let package = Package(
    name: "ThreebotCore",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "ThreebotCore", targets: ["ThreebotCore"])],
    targets: [
        .target(name: "ThreebotCore"),
        .testTarget(name: "ThreebotCoreTests", dependencies: ["ThreebotCore"]),
    ]
)
