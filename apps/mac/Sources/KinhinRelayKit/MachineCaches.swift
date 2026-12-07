import Foundation

/// What `kinhin-relay cache --json` prints (apps/cli/src/isolated/cache.rs): each repo's tool
/// cache on this Mac.
public struct MachineCaches: Equatable, Decodable {
  public struct Cache: Equatable, Decodable {
    public var repo: String
    public var bytes: Int64
  }

  public var caches: [Cache]

  /// Bytes in every cache.
  public var bytes: Int64 { caches.reduce(0) { $0 + $1.bytes } }

  public static func parse(_ data: Data) -> MachineCaches? {
    try? JSONDecoder().decode(MachineCaches.self, from: data)
  }
}
