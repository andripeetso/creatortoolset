import Darwin
import Foundation

/// What kind of network a host name or address is on.
public enum HostClass {
    public static func normalize(_ host: String) -> String {
        var h = host.lowercased()
        if h.hasPrefix("["), h.hasSuffix("]") { h = String(h.dropFirst().dropLast()) }
        while h.hasSuffix(".") { h.removeLast() }
        return h
    }

    public static func ipv4(_ host: String) -> [Int]? {
        let h = normalize(host)
        guard !h.isEmpty, !h.utf8.contains(0),
              !h.split(separator: ".", omittingEmptySubsequences: false).contains(where: { $0.count > 1 && $0.hasPrefix("0") }) else { return nil }
        var addr = in_addr()
        guard inet_pton(AF_INET, h, &addr) == 1 else { return nil }
        return withUnsafeBytes(of: &addr) { $0.map(Int.init) }
    }

    private static func ipv6(_ host: String) -> [UInt8]? {
        let h = normalize(host)
        guard h.contains(":"), !h.utf8.contains(0) else { return nil }
        var bare = h
        if let pct = h.firstIndex(of: "%") {
            guard h.index(after: pct) < h.endIndex else { return nil }
            bare = String(h[..<pct])
        }
        var addr = in6_addr()
        guard inet_pton(AF_INET6, bare, &addr) == 1 else { return nil }
        return withUnsafeBytes(of: &addr) { Array($0) }
    }

    /// Last 4 bytes of an IPv4-mapped IPv6 address (`::ffff:0:0/96`), or nil.
    private static func mappedIPv4(_ bytes: [UInt8]) -> [Int]? {
        guard bytes.count == 16,
              bytes[0..<10].allSatisfy({ $0 == 0 }),
              bytes[10] == 0xff, bytes[11] == 0xff else { return nil }
        return bytes[12..<16].map(Int.init)
    }

    private static func isPrivateIPv4(_ p: [Int]) -> Bool {
        p[0] == 0 || p[0] == 10 || p[0] == 127 || (p[0] == 100 && (64...127).contains(p[1]))
            || (p[0] == 172 && (16...31).contains(p[1])) || (p[0] == 192 && p[1] == 168)
            || (p[0] == 169 && p[1] == 254) || (p[0] == 198 && (18...19).contains(p[1]))
    }

    public static func isLoopback(_ host: String) -> Bool {
        let h = normalize(host)
        if h == "localhost" { return true }
        if let p = ipv4(h) { return p[0] == 127 }
        guard let b = ipv6(h) else { return false }
        if let p = mappedIPv4(b) { return p[0] == 127 }
        return b[0..<15].allSatisfy { $0 == 0 } && b[15] == 1
    }

    /// The tailnet's IPv6 range (`fd7a:115c:a1e0::/48`). A shared 100.64.0.0/10 address alone is a VPN until the server says it is its tailnet address.
    public static func isTailnet(_ host: String) -> Bool {
        guard let b = ipv6(host) else { return false }
        return b[0] == 0xfd && b[1] == 0x7a && b[2] == 0x11 && b[3] == 0x5c && b[4] == 0xa1 && b[5] == 0xe0
    }

    public static func isSharedAddressSpace(_ host: String) -> Bool {
        guard let p = ipv4(host) ?? ipv6(host).flatMap(mappedIPv4) else { return false }
        return p[0] == 100 && (64...127).contains(p[1])
    }

    public static func isPrivate(_ host: String) -> Bool {
        let h = normalize(host)
        if isLoopback(h) || h.hasSuffix(".localhost") || h.hasSuffix(".local") || h == "home.arpa"
            || h.hasSuffix(".home.arpa") || (!h.contains(".") && !h.contains(":")) { return true }
        if let p = ipv4(h) { return isPrivateIPv4(p) }
        guard let b = ipv6(h) else { return false }
        if b.allSatisfy({ $0 == 0 }) { return true }
        if let p = mappedIPv4(b) { return isPrivateIPv4(p) }
        return (b[0] & 0xfe) == 0xfc || (b[0] == 0xfe && (b[1] & 0xc0) == 0x80)
    }

    /// An IP literal or a `.local` name: typed without a scheme, it is http.
    public static func isLocalLiteral(_ host: String) -> Bool {
        let h = normalize(host)
        return h == "localhost" || h.hasSuffix(".local") || ipv4(h) != nil || ipv6(h) != nil
    }
}
