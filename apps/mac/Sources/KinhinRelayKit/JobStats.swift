import Foundation

/// How much this Mac has run: jobs today, and every job and the time they took. From the CLI's
/// files in ~/.kinhin-relay: history.jsonl, which keeps the newest jobs, and totals.json, which counts
/// the ones trimmed off it.
public struct JobStats: Equatable {
  public var today: Int
  public var jobs: Int
  public var durationMs: Double
  /// When the first job started.
  public var since: Date?

  /// Nil until this Mac has run a job.
  public static func load(home: URL, now: Date = Date(), calendar: Calendar = .current) -> JobStats? {
    parse(
      history: (try? Data(contentsOf: home.appendingPathComponent("history.jsonl"))) ?? Data(),
      totals: try? Data(contentsOf: home.appendingPathComponent("totals.json")),
      now: now, calendar: calendar)
  }

  static func parse(history: Data, totals: Data?, now: Date, calendar: Calendar) -> JobStats? {
    let decoder = JSONDecoder()
    let entries = history.split(separator: UInt8(ascii: "\n")).compactMap { try? decoder.decode(Entry.self, from: $0) }
    let trimmed = totals.flatMap { try? decoder.decode(Totals.self, from: $0) }
    let jobs = entries.count + (trimmed?.jobs ?? 0)
    guard jobs > 0 else { return nil }
    let startOfDay = calendar.startOfDay(for: now).timeIntervalSince1970 * 1000
    let sinceMs = ([trimmed?.sinceMs ?? 0] + entries.map(\.startedAtMs)).filter { $0 > 0 }.min()
    return JobStats(
      today: entries.filter { $0.startedAtMs >= startOfDay }.count,
      jobs: jobs,
      durationMs: entries.reduce(trimmed?.durationMs ?? 0) { $0 + $1.durationMs },
      since: sinceMs.map { Date(timeIntervalSince1970: $0 / 1000) })
  }

  /// "3 jobs today · 1.2K jobs and 5.2K minutes lifetime". CI time is in minutes, and big numbers
  /// are short.
  public func summary(locale: Locale = .current) -> String {
    func number(_ n: Int) -> String { n.formatted(.number.notation(.compactName).locale(locale)) }
    func jobsCount(_ n: Int) -> String { "\(number(n)) job\(n == 1 ? "" : "s")" }
    let minutes = Int((durationMs / 60_000).rounded())
    return "\(jobsCount(today)) today · \(jobsCount(jobs)) and \(number(minutes)) minute\(minutes == 1 ? "" : "s") lifetime"
  }

  private struct Entry: Decodable {
    var startedAtMs: Double
    var durationMs: Double
  }

  private struct Totals: Decodable {
    var jobs: Int
    var durationMs: Double
    var sinceMs: Double
  }
}
