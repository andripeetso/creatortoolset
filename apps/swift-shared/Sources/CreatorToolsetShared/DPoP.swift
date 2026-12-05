import CryptoKit
import Foundation
import Security

/// Raised when a DPoP proof is requested while the persisted key cannot be read from or saved to the Keychain.
public enum DPoPKeyError: Error, Equatable {
    case unavailable(OSStatus)
}

/// A proof-of-possession key (RFC 9449): a P-256 key (Secure Enclave or software) and its signing closure.
public struct DPoPKey {
    public let publicKey: P256.Signing.PublicKey
    public let sign: (Data) throws -> P256.Signing.ECDSASignature

    public init(publicKey: P256.Signing.PublicKey, sign: @escaping (Data) throws -> P256.Signing.ECDSASignature) {
        self.publicKey = publicKey
        self.sign = sign
    }

    public static func software(_ key: P256.Signing.PrivateKey) -> DPoPKey {
        DPoPKey(publicKey: key.publicKey, sign: { try key.signature(for: $0) })
    }

    /// An uncached placeholder key that refuses to sign with `.unavailable(status)` instead of minting an ephemeral key.
    public static func unavailable(_ status: OSStatus) -> DPoPKey {
        let ephemeral = P256.Signing.PrivateKey()
        return DPoPKey(publicKey: ephemeral.publicKey, sign: { _ in throw DPoPKeyError.unavailable(status) })
    }

    /// Decodes a stored `"se:<b64>"` or `"sw:<b64>"` Keychain record into a key.
    public static func decode(_ stored: String) -> DPoPKey? {
        guard stored.count >= 3, let data = Data(base64Encoded: String(stored.dropFirst(3))) else { return nil }
        if stored.hasPrefix("se:"), let key = try? SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data) {
            return DPoPKey(publicKey: key.publicKey, sign: { try key.signature(for: $0) })
        }
        if stored.hasPrefix("sw:"), let key = try? P256.Signing.PrivateKey(rawRepresentation: data) {
            return software(key)
        }
        return nil
    }

    /// Generates a new P-256 key (Secure Enclave when available, otherwise software) and its Keychain record.
    public static func generate(useSecureEnclave: Bool = SecureEnclave.isAvailable) -> (key: DPoPKey, encoded: String) {
        if useSecureEnclave, let key = try? SecureEnclave.P256.Signing.PrivateKey() {
            return (DPoPKey(publicKey: key.publicKey, sign: { try key.signature(for: $0) }),
                    "se:" + key.dataRepresentation.base64EncodedString())
        }
        let key = P256.Signing.PrivateKey()
        return (software(key), "sw:" + key.rawRepresentation.base64EncodedString())
    }

    /// Loads an existing key or generates and stores a new one ONLY when the Keychain reports `.notFound`.
    /// Transient Keychain errors (e.g. `errSecInteractionNotAllowed`) never overwrite or replace the stored key.
    public static func loadOrCreate(
        read: () -> KeychainItem.ReadResult,
        save: (Data) -> Bool,
        generate: () -> (key: DPoPKey, encoded: String) = { DPoPKey.generate() }
    ) -> Result<DPoPKey, DPoPKeyError> {
        switch read() {
        case .found(let data):
            guard let stored = String(data: data, encoding: .utf8), let key = decode(stored) else {
                return .failure(.unavailable(errSecDecode))
            }
            return .success(key)
        case .notFound:
            let created = generate()
            guard save(Data(created.encoded.utf8)) else {
                return .failure(.unavailable(errSecIO))
            }
            return .success(created.key)
        case .failed(let status):
            return .failure(.unavailable(status))
        }
    }

    /// The public key as a JWK: x and y, 32 bytes each.
    public var jwk: [String: String] {
        let raw = publicKey.rawRepresentation   // x || y
        return ["kty": "EC", "crv": "P-256", "x": DPoP.b64(raw.prefix(32)), "y": DPoP.b64(raw.suffix(32))]
    }

    /// RFC 7638: SHA-256 of the required members in lexical order, no spaces.
    public var thumbprint: String {
        let j = jwk
        let canonical = #"{"crv":"P-256","kty":"EC","x":"\#(j["x"]!)","y":"\#(j["y"]!)"}"#
        return DPoP.b64(Data(SHA256.hash(data: Data(canonical.utf8))))
    }
}

/// Thread-safe lazy cache for a device's DPoP key: caches only after a key is loaded or persisted, so a transient
/// Keychain error is retried on the next call instead of pinning an ephemeral key.
public final class DPoPKeyCache: @unchecked Sendable {
    private let lock = NSLock()
    private var cached: DPoPKey?
    private let loader: () -> Result<DPoPKey, DPoPKeyError>

    public init(
        read: @escaping () -> KeychainItem.ReadResult,
        save: @escaping (Data) -> Bool,
        generate: @escaping () -> (key: DPoPKey, encoded: String) = { DPoPKey.generate() }
    ) {
        self.loader = { DPoPKey.loadOrCreate(read: read, save: save, generate: generate) }
    }

    public func current() -> Result<DPoPKey, DPoPKeyError> {
        lock.lock()
        defer { lock.unlock() }
        if let cached { return .success(cached) }
        let result = loader()
        if case .success(let key) = result { cached = key }
        return result
    }
}

public enum DPoP {
    /// A proof for one request: `typ dpop+jwt`, ES256, the public key in the header; `htm`, `htu` (the URL without
    /// query or fragment), `iat`, a fresh `jti`, and `ath` (the token's hash) when a token rides with it.
    public static func proof(method: String, url: URL, accessToken: String? = nil, key: DPoPKey,
                             now: Date = Date(), jti: String = UUID().uuidString) throws -> String {
        let header: [String: Any] = ["typ": "dpop+jwt", "alg": "ES256", "jwk": key.jwk]
        var claims: [String: Any] = ["jti": jti, "htm": method.uppercased(), "htu": htu(url), "iat": Int(now.timeIntervalSince1970)]
        if let accessToken { claims["ath"] = b64(Data(SHA256.hash(data: Data(accessToken.utf8)))) }
        let input = try b64(json(header)) + "." + b64(json(claims))
        // CryptoKit's raw signature is r || s, 64 bytes: the JWS form of ES256
        return input + "." + b64(try key.sign(Data(input.utf8)).rawRepresentation)
    }

    public static func htu(_ url: URL) -> String {
        var parts = URLComponents(url: url, resolvingAgainstBaseURL: true) ?? URLComponents()
        parts.query = nil
        parts.fragment = nil
        parts.scheme = parts.scheme?.lowercased()
        parts.host = parts.host?.lowercased()
        if (parts.scheme == "https" && parts.port == 443) || (parts.scheme == "http" && parts.port == 80) {
            parts.port = nil
        }
        if parts.path.isEmpty { parts.path = "/" }
        return parts.url?.absoluteString ?? url.absoluteString
    }

    private static func json(_ object: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
    }

    public static func b64<D: DataProtocol>(_ data: D) -> String {
        Base64URL.encode(data)
    }

    public static func unb64(_ text: String) -> Data? {
        Base64URL.decode(text)
    }
}
