import CryptoKit
import CreatorToolsetShared
import Foundation
import Security

typealias DPoPKey = CreatorToolsetShared.DPoPKey
typealias DPoP = CreatorToolsetShared.DPoP

extension DPoPKey {
    private static let cache = DPoPKeyCache(
        read: { KeyItem.readResult() },
        save: { KeyItem.save(String(decoding: $0, as: UTF8.self)) }
    )

    /// This Mac's key, made on first use when missing (`errSecItemNotFound`). Nil when the Keychain won't read or
    /// keep it; transient errors never overwrite an existing key and are retried on the next call.
    static var shared: DPoPKey? {
        guard case .success(let key) = cache.current() else { return nil }
        return key
    }
}

/// The key's Keychain item: this device only, so a software key never goes into a backup or onto another Mac (a Secure
/// Enclave key's blob is of no use elsewhere anyway). In the data-protection Keychain when the build may use it; a build
/// without its entitlement keeps it in the file-based Keychain (the same question Plugins.swift asks).
enum KeyItem {
    static let service = Account.vault, account = "dpop-key"

    static func query(dataProtection: Bool) -> [String: Any] {
        KeychainItem.query(service: service, account: account, dataProtection: dataProtection)
    }

    /// Whether the data-protection Keychain can be used (KeychainItem.dataProtectionAvailable).
    static var protected: Bool { KeychainItem.dataProtectionAvailable(service: service) }

    static func readResult() -> KeychainItem.ReadResult {
        KeychainItem.readResult(service: service, account: account, dataProtection: protected)
    }

    static func read() -> String? {
        guard case .found(let data) = readResult() else { return nil }
        return String(decoding: data, as: UTF8.self)
    }

    /// The new item: readable after the first unlock, on this device only.
    static func adding(_ value: String, dataProtection: Bool) -> [String: Any] {
        var q = query(dataProtection: dataProtection)
        q[kSecValueData as String] = Data(value.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return q
    }

    static func save(_ value: String) -> Bool {
        SecItemAdd(adding(value, dataProtection: protected) as CFDictionary, nil) == errSecSuccess
    }
}

/// Which account tokens this Mac bound to its key: their SHA-256, the last few (a sign-in to another account keeps
/// the old token for a moment, to leave it). A token not listed is a plain one from an app before binding.
enum BoundTokens {
    private static let key = "accountBoundTokens"
    private static func hash(_ token: String) -> String { SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined() }
    static func contains(_ token: String) -> Bool { (UserDefaults.standard.stringArray(forKey: key) ?? []).contains(hash(token)) }
    static func add(_ token: String) {
        let list = (UserDefaults.standard.stringArray(forKey: key) ?? []).filter { $0 != hash(token) } + [hash(token)]
        UserDefaults.standard.set(Array(list.suffix(8)), forKey: key)
    }
}
