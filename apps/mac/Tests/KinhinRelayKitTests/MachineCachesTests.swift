import Foundation
import KinhinRelayKit
import XCTest

final class MachineCachesTests: XCTestCase {
  func testReadsTheCLIsCaches() {
    let json = #"{"caches":[{"bytes":2048,"repo":"acme/app","usedAt":1},{"bytes":1024,"repo":"acme/web","usedAt":2}],"path":"/x"}"#
    let caches = MachineCaches.parse(Data(json.utf8))
    XCTAssertEqual(caches?.caches.map(\.repo), ["acme/app", "acme/web"])
    XCTAssertEqual(caches?.bytes, 3072)
    XCTAssertEqual(MachineCaches.parse(Data(#"{"caches":[],"path":"/x"}"#.utf8))?.bytes, 0)
    XCTAssertNil(MachineCaches.parse(Data("nope".utf8)))
  }
}
