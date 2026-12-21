// swift-tools-version: 5.10
import PackageDescription

let package = Package(
  name: "KinhinRelay",
  platforms: [.macOS(.v14)],
  dependencies: [
    // Updates. Keep in step with scripts/setup-sparkle.sh, which fetches the same version's
    // framework (embedded in the app) and its signing tools.
    .package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.11.0"),
  ],
  targets: [
    // What the app reads from and says to `kinhin-relay connect --events`, kept apart from the UI so
    // `swift test` covers it.
    .target(name: "KinhinRelayKit"),
    .testTarget(
      name: "KinhinRelayKitTests",
      dependencies: ["KinhinRelayKit"]
    ),
  ]
)

// The app itself needs macOS. Elsewhere (Linux CI) the package is just KinhinRelayKit and its
// tests, so `swift test` checks the CLI's events on every pull request.
#if os(macOS)
  package.targets.append(
    .executableTarget(
      name: "KinhinRelay",
      dependencies: ["KinhinRelayKit", .product(name: "Sparkle", package: "Sparkle")],
      // build-app.sh puts Sparkle.framework in Contents/Frameworks.
      linkerSettings: [.unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks"])]
    ))
#endif
