import AppKit
import KinhinRelayKit
import SwiftUI

/// The Settings window: General, Workspaces, Linux VMs and About.
struct SettingsView: View {
  var body: some View {
    TabView {
      GeneralSettings().tabItem { Label("General", systemImage: "gearshape") }
      WorkspaceSettings().tabItem { Label("Workspaces", systemImage: "person.2") }
      VMSettings().tabItem { Label("Linux VMs", systemImage: "shippingbox") }
      AboutView().tabItem { Label("About", systemImage: "info.circle") }
    }
    .frame(width: 460)
    .onAppear { AppWindows.opened() }
    .onDisappear { AppWindows.closed() }
  }
}

private struct GeneralSettings: View {
  @AppStorage(AppSettings.Key.concurrency) private var concurrency = 0
  @AppStorage(AppSettings.Key.crashReportsOff) private var crashReportsOff = false
  @State private var openAtLogin = AppSettings.opensAtLogin
  @State private var checksForUpdates = Updates.shared.updater?.automaticallyChecksForUpdates ?? false

  var body: some View {
    Form {
      Toggle("Open at login", isOn: $openAtLogin)
        .onChange(of: openAtLogin) { _, on in
          AppSettings.opensAtLogin = on
          openAtLogin = AppSettings.opensAtLogin
        }
      if let updater = Updates.shared.updater {
        Toggle("Check for updates automatically", isOn: $checksForUpdates)
          .onChange(of: checksForUpdates) { _, on in updater.automaticallyChecksForUpdates = on }
      }
      NotifyToggle()
      Toggle("Offer to send a report after a crash", isOn: Binding(get: { !crashReportsOff }, set: { crashReportsOff = !$0 }))
      Picker("Jobs at once", selection: $concurrency) {
        Text("Automatic").tag(0)
        ForEach(1...8, id: \.self) { Text("\($0)").tag($0) }
      }
      ApplyNote()
    }
    .formStyle(.grouped)
    .fixedSize(horizontal: false, vertical: true)
  }
}

private struct VMSettings: View {
  @AppStorage(AppSettings.Key.cpus) private var cpus = 0
  @AppStorage(AppSettings.Key.memoryGB) private var memoryGB = 0
  @AppStorage(AppSettings.Key.macOSJobs) private var macOSJobs = false
  @AppStorage(AppSettings.Key.localNetwork) private var localNetwork = false

  var body: some View {
    Form {
      Section {
        Picker("CPUs per job", selection: $cpus) {
          Text("Automatic").tag(0)
          ForEach([2, 4, 6, 8, 12], id: \.self) { Text("\($0)").tag($0) }
        }
        Picker("Memory per job", selection: $memoryGB) {
          Text("Automatic").tag(0)
          ForEach([4, 8, 12, 16, 24], id: \.self) { Text("\($0) GB").tag($0) }
        }
        Toggle("Let jobs reach this Mac and your local network", isOn: $localNetwork)
        Toggle("Also take macOS jobs, which run on this Mac itself", isOn: $macOSJobs)
      } footer: {
        Text("Each job runs in its own Linux VM on a Mac with Apple silicon, macOS 26 and Apple's container tool.")
      }
      CacheSettings()
      ApplyNote()
    }
    .formStyle(.grouped)
    .fixedSize(horizontal: false, vertical: true)
  }
}

/// The tool caches each repo keeps between jobs (`kinhin-relay cache`). 0 is the CLI's default.
private struct CacheSettings: View {
  @AppStorage(AppSettings.Key.cacheOff) private var cacheOff = false
  @AppStorage(AppSettings.Key.cacheGB) private var cacheGB = 0
  @AppStorage(AppSettings.Key.cacheTotalGB) private var cacheTotalGB = 0
  @AppStorage(AppSettings.Key.cacheDays) private var cacheDays = 0
  @AppStorage(AppSettings.Key.dockerCacheOff) private var dockerCacheOff = false
  @AppStorage(AppSettings.Key.dockerCacheGB) private var dockerCacheGB = 0
  @State private var used: Int64?
  @State private var clearing = false

  var body: some View {
    Section {
      Toggle("Keep tool caches between jobs", isOn: Binding(get: { !cacheOff }, set: { cacheOff = !$0 }))
      if !cacheOff {
        Picker("Size per repo", selection: $cacheGB) {
          ForEach([(5, "5 GB"), (0, "10 GB"), (20, "20 GB"), (50, "50 GB")], id: \.0) { Text($0.1).tag($0.0) }
        }
        Picker("Size in all", selection: $cacheTotalGB) {
          ForEach([(20, "20 GB"), (0, "30 GB"), (50, "50 GB"), (100, "100 GB")], id: \.0) { Text($0.1).tag($0.0) }
        }
        Picker("Clear after unused for", selection: $cacheDays) {
          ForEach([(1, "1 day"), (3, "3 days"), (0, "7 days"), (14, "14 days"), (30, "30 days")], id: \.0) {
            Text($0.1).tag($0.0)
          }
        }
        Toggle(
          "Keep Docker images between jobs",
          isOn: Binding(get: { !dockerCacheOff }, set: { dockerCacheOff = !$0 })
        )
        if !dockerCacheOff {
          Picker("Docker size per repo", selection: $dockerCacheGB) {
            ForEach([(5, "5 GB"), (0, "10 GB"), (20, "20 GB"), (50, "50 GB")], id: \.0) { Text($0.1).tag($0.0) }
          }
        }
      }
      LabeledContent("In use") {
        HStack {
          Text(used.map { ByteCountFormatter.string(fromByteCount: $0, countStyle: .file) } ?? "…")
            .foregroundStyle(.secondary)
          Button("Clear Caches") { Task { await clear() } }
            .disabled(clearing || used == 0)
        }
      }
    } footer: {
      Text("Each repo keeps its own npm, pip, Cargo and other caches, and its Docker images and build cache. Only jobs from the default branch save to them. Other jobs can read them, and anything they change goes away with the VM.")
    }
    .task { await measure() }
  }

  private func measure() async {
    guard let output = try? await CLI.run(["cache", "--json"]), output.status == 0 else { return }
    used = MachineCaches.parse(output.stdout)?.bytes
  }

  private func clear() async {
    clearing = true
    if let output = try? await CLI.run(["cache", "clear"]), output.status == 0 { used = 0 }
    clearing = false
  }
}

private struct ApplyNote: View {
  var body: some View {
    Text("Changes apply the next time you turn it on.")
      .foregroundStyle(.secondary)
  }
}

private struct AboutView: View {
  private let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
  private let cliVersion = Bundle.main.object(forInfoDictionaryKey: "RRCLIVersion") as? String

  var body: some View {
    VStack(spacing: 10) {
      Image(nsImage: NSApp.applicationIconImage)
        .resizable()
        .frame(width: 96, height: 96)
      Text("Kinhin Relay").font(.title2.weight(.semibold))
      if let version {
        Text(cliVersion.map { "Version \(version) (CLI \($0))" } ?? "Version \(version)")
          .foregroundStyle(.secondary)
      }
      HStack(spacing: 16) {
        Link("Website", destination: URL(string: "https://relay.kinhin.dev")!)
        Link("Docs", destination: URL(string: "https://relay.kinhin.dev/docs")!)
        Link("GitHub", destination: URL(string: "https://github.com/RabinApps/kinhin-relay")!)
      }
      .padding(.top, 4)
      HStack(spacing: 10) {
        if Updates.shared.updater != nil {
          Button("Check for Updates…") { Updates.shared.checkForUpdates() }
        }
        Button("Show Log") { NSWorkspace.shared.open(CLI.log) }
      }
      .padding(.top, 8)
    }
    .frame(maxWidth: .infinity)
    .padding(24)
  }
}
