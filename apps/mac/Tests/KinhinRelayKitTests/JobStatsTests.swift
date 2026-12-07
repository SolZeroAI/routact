import Foundation
@testable import KinhinRelayKit
import XCTest

final class JobStatsTests: XCTestCase {
  private let calendar: Calendar = {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "America/New_York")!
    return calendar
  }()
  // 2026-12-04 15:00 in New York.
  private let now = Date(timeIntervalSince1970: 1_796_414_400)

  private func line(_ startedAt: Date, _ durationMs: Int) -> String {
    #"{"v":1,"routeId":"r","state":"finished","slot":1,"startedAt":"","startedAtMs":\#(Int(startedAt.timeIntervalSince1970 * 1000)),"durationMs":\#(durationMs)}"#
  }

  func testAddsTheTrimmedJobsToTheHistorysOwn() {
    let history = [
      line(now.addingTimeInterval(-86_400), 60_000),  // yesterday
      line(now.addingTimeInterval(-3_600), 60_000),
      "not json",
      line(now.addingTimeInterval(-60), 60_000),
    ].joined(separator: "\n")
    let totals = #"{"jobs":1201,"durationMs":309420000,"sinceMs":1764547200000}"#
    let stats = JobStats.parse(history: Data(history.utf8), totals: Data(totals.utf8), now: now, calendar: calendar)
    XCTAssertEqual(stats?.today, 2)
    XCTAssertEqual(stats?.jobs, 1204)
    XCTAssertEqual(stats?.since, Date(timeIntervalSince1970: 1_764_547_200))
    XCTAssertEqual(stats?.summary(locale: Locale(identifier: "en_US")), "2 jobs today · 1.2K jobs and 5.2K minutes lifetime")
  }

  func testCountsTheHistoryBeforeAnyJobIsTrimmed() {
    let history = line(now.addingTimeInterval(-60), 45 * 60_000)
    let stats = JobStats.parse(history: Data(history.utf8), totals: nil, now: now, calendar: calendar)
    XCTAssertEqual(stats?.summary(locale: Locale(identifier: "en_US")), "1 job today · 1 job and 45 minutes lifetime")
  }

  func testNothingBeforeTheFirstJob() {
    XCTAssertNil(JobStats.parse(history: Data(), totals: nil, now: now, calendar: calendar))
  }
}
