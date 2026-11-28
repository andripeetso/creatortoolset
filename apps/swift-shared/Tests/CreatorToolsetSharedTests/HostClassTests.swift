import XCTest
import CreatorToolsetShared

/// The host rules both apps read: loopback, private and tailnet addresses, in their bracketed and trailing-dot forms.
final class HostClassTests: XCTestCase {
    func testLoopbackPrivateAndPublicHosts() {
        XCTAssertTrue(HostClass.isLoopback("[::1]"))
        XCTAssertTrue(HostClass.isLoopback("0:0:0:0:0:0:0:1"))
        XCTAssertTrue(HostClass.isLoopback("0000:0000:0000:0000:0000:0000:0000:0001"))
        XCTAssertTrue(HostClass.isLoopback("::0:1"))
        XCTAssertTrue(HostClass.isLoopback("127.0.0.2"))
        XCTAssertTrue(HostClass.isLoopback("::ffff:127.0.0.1"))
        XCTAssertTrue(HostClass.isLoopback("::ffff:7f00:1"))
        XCTAssertTrue(HostClass.isLoopback("LOCALHOST."))
        XCTAssertFalse(HostClass.isLoopback("tinyacrobatics.example"))
        XCTAssertFalse(HostClass.isLoopback("::ffff:8.8.8.8"))

        XCTAssertTrue(HostClass.isPrivate("10.0.0.2"))
        XCTAssertTrue(HostClass.isPrivate("fe80::1"))
        XCTAssertTrue(HostClass.isPrivate("fe80::1%en0"))
        XCTAssertTrue(HostClass.isPrivate("fc00::1"))
        XCTAssertTrue(HostClass.isPrivate("::"))
        XCTAssertTrue(HostClass.isPrivate("0:0:0:0:0:0:0:0"))
        XCTAssertFalse(HostClass.isPrivate("8.8.8.8"))
        XCTAssertFalse(HostClass.isPrivate("2001:4860:4860::8888"))
        XCTAssertFalse(HostClass.isPrivate("::fc00:1"))
        XCTAssertFalse(HostClass.isPrivate("fec0::1"))
    }

    func testIPv4MappedIPv6Classification() {
        XCTAssertTrue(HostClass.isPrivate("::ffff:127.0.0.1"))
        XCTAssertTrue(HostClass.isPrivate("::ffff:10.0.0.1"))
        XCTAssertTrue(HostClass.isPrivate("::ffff:169.254.169.254"))
        XCTAssertTrue(HostClass.isPrivate("::ffff:172.16.0.1"))
        XCTAssertTrue(HostClass.isPrivate("::ffff:10.0.0.1"))
        XCTAssertTrue(HostClass.isPrivate("::ffff:100.64.0.1"))
        XCTAssertTrue(HostClass.isPrivate("::ffff:0a00:0001"))
        XCTAssertTrue(HostClass.isPrivate("[::ffff:10.0.0.1]"))
        XCTAssertTrue(HostClass.isSharedAddressSpace("::ffff:100.64.0.1"))

        XCTAssertFalse(HostClass.isPrivate("::ffff:8.8.8.8"))
        XCTAssertFalse(HostClass.isPrivate("::ffff:1.1.1.1"))
        XCTAssertFalse(HostClass.isSharedAddressSpace("::ffff:8.8.8.8"))
    }

    func testStrictIPv4Parsing() {
        XCTAssertEqual(HostClass.ipv4("127.0.0.1"), [127, 0, 0, 1])
        XCTAssertEqual(HostClass.ipv4("0.0.0.0"), [0, 0, 0, 0])
        XCTAssertEqual(HostClass.ipv4("10.0.0.2."), [10, 0, 0, 2])
        XCTAssertNil(HostClass.ipv4("+127.0.0.1"))
        XCTAssertNil(HostClass.ipv4("-1.0.0.1"))
        XCTAssertNil(HostClass.ipv4("0127.0.0.1"))
        XCTAssertNil(HostClass.ipv4("256.1.1.1"))
        XCTAssertNil(HostClass.ipv4("127.1"))
        XCTAssertNil(HostClass.ipv4("127.0.0.1\0"))
        XCTAssertFalse(HostClass.isLoopback("+127.0.0.1"))
        XCTAssertFalse(HostClass.isPrivate("+10.0.0.1"))
    }

    func testTailnetSharedSpaceAndLocalLiteral() {
        XCTAssertTrue(HostClass.isTailnet("fd7a:115c:a1e0::1"))
        XCTAssertTrue(HostClass.isTailnet("[FD7A:115C:A1E0:0:0:0:0:1]"))
        XCTAssertFalse(HostClass.isTailnet("fd7a:115c:a1e1::1"))
        XCTAssertFalse(HostClass.isTailnet("fd7a:115c:a1e0:zzzz"))

        XCTAssertTrue(HostClass.isSharedAddressSpace("100.64.0.1"))
        XCTAssertTrue(HostClass.isSharedAddressSpace("100.127.255.254"))
        XCTAssertFalse(HostClass.isSharedAddressSpace("100.63.255.255"))
        XCTAssertFalse(HostClass.isSharedAddressSpace("100.128.0.1"))

        XCTAssertTrue(HostClass.isLocalLiteral("10.0.0.5"))
        XCTAssertTrue(HostClass.isLocalLiteral("[::1]"))
        XCTAssertTrue(HostClass.isLocalLiteral("mac.local"))
        XCTAssertFalse(HostClass.isLocalLiteral("not:an:ip:literal"))
        XCTAssertFalse(HostClass.isLocalLiteral("example.com"))
    }
}
