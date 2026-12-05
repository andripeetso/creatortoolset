import CryptoKit
import Foundation
import Security
import XCTest
import CreatorToolsetShared

final class DPoPAndPkceTests: XCTestCase {
    func testBase64URLRoundTripAndStrictDecode() {
        XCTAssertEqual(Base64URL.encode(Data([0xfb, 0xff, 0xfe])), "-__-")
        XCTAssertEqual(Base64URL.encode(Data([0xff])), "_w")
        XCTAssertEqual(Base64URL.decode("-__-"), Data([0xfb, 0xff, 0xfe]))
        XCTAssertEqual(Base64URL.decode("_w"), Data([0xff]))
        XCTAssertEqual(Base64URL.decode(""), Data())
        XCTAssertNil(Base64URL.decode("a+b="))
        XCTAssertNil(Base64URL.decode("a/b"))
        XCTAssertNil(Base64URL.decode("a"))
    }

    func testPkceFollowsRFC7636() {
        XCTAssertEqual(Pkce(verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk").challenge,
                       "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        XCTAssertEqual(Pkce.base64url(Data([0xfb, 0xff, 0xfe])), "-__-")
        let a = Pkce.make(), b = Pkce.make()
        XCTAssertEqual(a.verifier.count, 43)
        XCTAssertEqual(a.challenge.count, 43)
        XCTAssertNotEqual(a.verifier, b.verifier)
    }

    func testDPoPProofAndThumbprint() throws {
        let key = DPoPKey.software(P256.Signing.PrivateKey())
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let proof = try DPoP.proof(method: "post", url: URL(string: "http://[FD7A:115C:A1E0::5]:43190/api/x?y=1#z")!,
                                   accessToken: "tok", key: key, now: now, jti: "j1")
        let parts = proof.split(separator: ".").map(String.init)
        XCTAssertEqual(parts.count, 3)
        let header = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(DPoP.unb64(parts[0]))) as? [String: Any])
        XCTAssertEqual(header["typ"] as? String, "dpop+jwt")
        XCTAssertEqual(header["alg"] as? String, "ES256")
        XCTAssertEqual(header["jwk"] as? [String: String], key.jwk)
        let claims = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(DPoP.unb64(parts[1]))) as? [String: Any])
        XCTAssertEqual(claims["htm"] as? String, "POST")
        XCTAssertEqual(claims["htu"] as? String, "http://[fd7a:115c:a1e0::5]:43190/api/x")
        XCTAssertEqual(claims["iat"] as? Int, 1_800_000_000)
        XCTAssertEqual(claims["jti"] as? String, "j1")
        XCTAssertEqual(claims["ath"] as? String, DPoP.b64(Data(SHA256.hash(data: Data("tok".utf8)))))
        let sig = try P256.Signing.ECDSASignature(rawRepresentation: XCTUnwrap(DPoP.unb64(parts[2])))
        XCTAssertTrue(key.publicKey.isValidSignature(sig, for: Data((parts[0] + "." + parts[1]).utf8)))
        XCTAssertEqual(key.thumbprint.count, 43)
        XCTAssertEqual(DPoP.htu(URL(string: "https://EXAMPLE.com:443/v1/computers?a=1#b")!), "https://example.com/v1/computers")
        XCTAssertEqual(DPoP.htu(URL(string: "http://example.com:80")!), "http://example.com/")
        XCTAssertEqual(DPoP.htu(URL(string: "https://example.com:8443/v1/computers")!), "https://example.com:8443/v1/computers")
    }

    func testTransientKeychainErrorNeverOverwritesOrPinsDPoPKey() throws {
        let persisted = P256.Signing.PrivateKey()
        let stored = Data(("sw:" + persisted.rawRepresentation.base64EncodedString()).utf8)
        var locked = true
        var saveCalls = 0
        var generateCalls = 0

        let cache = DPoPKeyCache(
            read: { locked ? .failed(errSecInteractionNotAllowed) : .found(stored) },
            save: { _ in saveCalls += 1; return true },
            generate: { generateCalls += 1; return DPoPKey.generate(useSecureEnclave: false) }
        )

        // While the Keychain is locked, no key is generated or written and signing fails with the OSStatus.
        let first = cache.current()
        guard case .failure(.unavailable(let status)) = first else {
            return XCTFail("Expected unavailable error while Keychain is locked")
        }
        XCTAssertEqual(status, errSecInteractionNotAllowed)
        XCTAssertEqual(saveCalls, 0)
        XCTAssertEqual(generateCalls, 0)
        XCTAssertThrowsError(try DPoP.proof(method: "GET", url: URL(string: "https://a.example/")!, key: .unavailable(status))) { error in
            XCTAssertEqual(error as? DPoPKeyError, .unavailable(errSecInteractionNotAllowed))
        }

        // Once unlocked, the next call retries and loads the original persisted key.
        locked = false
        guard case .success(let loaded) = cache.current() else {
            return XCTFail("Expected persisted key after Keychain unlocks")
        }
        XCTAssertEqual(loaded.thumbprint, DPoPKey.software(persisted).thumbprint)
        XCTAssertEqual(saveCalls, 0)
        XCTAssertEqual(generateCalls, 0)
    }

    func testMissingKeychainItemGeneratesAndPersistsOnce() {
        var saved: Data?
        var generateCalls = 0
        let cache = DPoPKeyCache(
            read: { saved.map { .found($0) } ?? .notFound },
            save: { saved = $0; return true },
            generate: { generateCalls += 1; return DPoPKey.generate(useSecureEnclave: false) }
        )

        guard case .success(let first) = cache.current(),
              case .success(let second) = cache.current() else {
            return XCTFail("Expected key generation on .notFound")
        }
        XCTAssertNotNil(saved)
        XCTAssertEqual(generateCalls, 1)
        XCTAssertEqual(first.thumbprint, second.thumbprint)
    }
}
