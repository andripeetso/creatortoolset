import CryptoKit
import Foundation
import Security

/// A PKCE pair: the app keeps `verifier` (32 random bytes, base64url, 43 chars) and sends `challenge`
/// (base64url of its SHA-256) when it starts a sign-in, so only this app can redeem the code that sign-in ends with.
public struct Pkce: Equatable, Sendable {
    public let verifier: String
    public let challenge: String

    public init(verifier: String) {
        self.verifier = verifier
        self.challenge = Base64URL.encode(Data(SHA256.hash(data: Data(verifier.utf8))))
    }

    public static func make() -> Pkce {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return Pkce(verifier: Base64URL.encode(Data(bytes)))
    }

    public static func base64url(_ data: Data) -> String {
        Base64URL.encode(data)
    }
}
