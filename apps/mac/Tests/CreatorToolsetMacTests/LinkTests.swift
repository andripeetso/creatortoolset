import Foundation
import XCTest
@testable import CreatorToolsetMac

final class LinkTests: XCTestCase {
    private let site = URL(string: "http://127.0.0.1:43128")!

    func testTheAppSchemeOpensThatPage() {
        XCTAssertEqual(appHref(from: URL(string: "creatortoolset://review/abc-1?v=2")!, site: site), "/review/abc-1?v=2")
        XCTAssertEqual(appHref(from: URL(string: "creatortoolset://")!, site: site), "/")
        XCTAssertEqual(appHref(from: URL(string: "creatortoolset://workshop/sessions/s1#chat")!, site: site), "/workshop/sessions/s1#chat")
    }

    func testTheSitesOwnLinksOpenTooAndNothingElse() {
        XCTAssertEqual(appHref(from: URL(string: "http://127.0.0.1:43128/review/abc?v=2")!, site: site), "/review/abc?v=2")
        XCTAssertEqual(appHref(from: URL(string: "http://127.0.0.1:43128")!, site: site), "/")
        XCTAssertNil(appHref(from: URL(string: "https://example.com/review/abc")!, site: site))
        XCTAssertNil(appHref(from: URL(string: "file:///etc/passwd")!, site: site))
    }

    func testOpenLinkParsesServerAndRoute() {
        let target = "https://studio.tinyacrobatics.example/review/11111111-2222-3333-4444-555555555555?v=2#c1"
        let encoded = target.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!
        XCTAssertEqual(
            openLink(from: URL(string: "creatortoolset://open?link=" + encoded)!),
            OpenLink(site: URL(string: "https://studio.tinyacrobatics.example")!, href: "/review/11111111-2222-3333-4444-555555555555?v=2#c1")
        )
        // root path and loopback http
        XCTAssertEqual(
            openLink(from: URL(string: "creatortoolset://open?link=https%3A%2F%2Fstudio.tinyacrobatics.example")!),
            OpenLink(site: URL(string: "https://studio.tinyacrobatics.example")!, href: "/")
        )
        XCTAssertEqual(
            openLink(from: URL(string: "creatortoolset://open?link=http%3A%2F%2F127.0.0.1%3A43128%2Freview%2Fa1")!),
            OpenLink(site: URL(string: "http://127.0.0.1:43128")!, href: "/review/a1")
        )
        // leading slashes collapse so the relative href stays on the target site
        XCTAssertEqual(
            openLink(from: URL(string: "creatortoolset://open?link=https%3A%2F%2Fstudio.tinyacrobatics.example%2F%2F%2Fother.example%2Fphish")!),
            OpenLink(site: URL(string: "https://studio.tinyacrobatics.example")!, href: "/other.example/phish")
        )
        // refuses non-https remote hosts, non-open hosts, missing link, and non-web schemes
        XCTAssertNil(openLink(from: URL(string: "creatortoolset://open?link=http%3A%2F%2Fstudio.tinyacrobatics.example%2Freview%2Fa1")!))
        XCTAssertNil(openLink(from: URL(string: "creatortoolset://open?link=file%3A%2F%2F%2Fetc%2Fpasswd")!))
        XCTAssertNil(openLink(from: URL(string: "creatortoolset://open")!))
        XCTAssertNil(openLink(from: URL(string: "creatortoolset://review/abc")!))
        XCTAssertNil(openLink(from: URL(string: "creatortoolset://join?link=" + encoded)!))
    }

    func testMatchingServerIDMatchesListedAndLocalServers() {
        let list = [
            ServerEntry(id: thisMacID, name: "This Mac", url: ""),
            ServerEntry(id: "s1", name: "Studio", url: "https://studio.tinyacrobatics.example"),
            ServerEntry(id: "s2", name: "Port", url: "https://studio.tinyacrobatics.example:8443"),
        ]
        XCTAssertEqual(matchingServerID(for: URL(string: "https://studio.tinyacrobatics.example")!, in: list, local: site), "s1")
        XCTAssertEqual(matchingServerID(for: URL(string: "https://STUDIO.tinyacrobatics.example:443")!, in: list, local: site), "s1")
        XCTAssertEqual(matchingServerID(for: URL(string: "https://studio.tinyacrobatics.example:8443")!, in: list, local: site), "s2")
        XCTAssertEqual(matchingServerID(for: site, in: list, local: site), thisMacID)
        XCTAssertNil(matchingServerID(for: URL(string: "https://other.tinyacrobatics.example")!, in: list, local: site))
    }
}
