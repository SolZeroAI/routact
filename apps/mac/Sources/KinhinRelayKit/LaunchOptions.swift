/// The settings the app starts `kinhin-relay connect --events` with.
public struct LaunchOptions: Equatable {
  public enum Share: String { case onlyMe = "only-me", anyone }

  /// 0 leaves each to the CLI's default.
  public var concurrency = 0
  public var cpus = 0
  public var memoryGB = 0
  public var macOSJobs = false
  public var localNetwork = false
  /// Starts each VM with no tool caches from earlier jobs.
  public var cacheOff = false
  /// Cache limits: GB per repo, GB in all, and days unused. 0 leaves each to the CLI's default.
  public var cacheGB = 0
  public var cacheTotalGB = 0
  public var cacheDays = 0
  /// Starts Docker empty in each VM, with no images or build cache from earlier jobs.
  public var dockerCacheOff = false
  /// The size of each repo's Docker disk in GB. 0 is the CLI's default.
  public var dockerCacheGB = 0
  /// Only for the first sign-in: after that, sharing is changed with `kinhin-relay share`.
  public var share: Share?

  public init(
    concurrency: Int = 0, cpus: Int = 0, memoryGB: Int = 0, macOSJobs: Bool = false,
    localNetwork: Bool = false, cacheOff: Bool = false, cacheGB: Int = 0, cacheTotalGB: Int = 0,
    cacheDays: Int = 0, dockerCacheOff: Bool = false, dockerCacheGB: Int = 0, share: Share? = nil
  ) {
    self.concurrency = concurrency
    self.cpus = cpus
    self.memoryGB = memoryGB
    self.macOSJobs = macOSJobs
    self.localNetwork = localNetwork
    self.cacheOff = cacheOff
    self.cacheGB = cacheGB
    self.cacheTotalGB = cacheTotalGB
    self.cacheDays = cacheDays
    self.dockerCacheOff = dockerCacheOff
    self.dockerCacheGB = dockerCacheGB
    self.share = share
  }

  public var arguments: [String] {
    var arguments = ["connect", "--events"]
    if concurrency > 0 { arguments += ["--concurrency", String(concurrency)] }
    if cpus > 0 { arguments += ["--cpus", String(cpus)] }
    if memoryGB > 0 { arguments += ["--memory", String(memoryGB)] }
    if macOSJobs { arguments.append("--macos") }
    if localNetwork { arguments.append("--local-network") }
    if cacheOff {
      arguments.append("--no-cache")
    } else {
      if cacheGB > 0 { arguments += ["--cache-gb", String(cacheGB)] }
      if cacheTotalGB > 0 { arguments += ["--cache-total-gb", String(cacheTotalGB)] }
      if cacheDays > 0 { arguments += ["--cache-days", String(cacheDays)] }
      if dockerCacheOff {
        arguments.append("--no-docker-cache")
      } else if dockerCacheGB > 0 {
        arguments += ["--docker-cache-gb", String(dockerCacheGB)]
      }
    }
    if let share { arguments += ["--share", share.rawValue] }
    return arguments
  }
}
