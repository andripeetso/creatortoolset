import CreatorToolsetShared
import Foundation
import Security

// Compiled into the app and the Share extension.

typealias DPoPKey = CreatorToolsetShared.DPoPKey
typealias DPoP = CreatorToolsetShared.DPoP

extension DPoPKey {
    private static let service = "creator-toolset.server"   // matches Keychain.service in SavedServers.swift
    private static let account = "dpop-key"

    private static let cache = DPoPKeyCache(
        read: { KeychainItem.readResult(service: service, account: account) },
        save: { Keychain.set(account, String(decoding: $0, as: UTF8.self)) }
    )

    /// This phone's proof-of-possession key (RFC 9449), loaded from the Keychain or created only when missing
    /// (`errSecItemNotFound`). A transient Keychain error (e.g. locked device) never overwrites the key or pins
    /// an ephemeral one: signing fails until the next call can read the stored key.
    static var shared: DPoPKey {
        switch cache.current() {
        case .success(let key): return key
        case .failure(.unavailable(let status)): return .unavailable(status)
        }
    }
}

extension DPoP {
    static func proof(method: String, url: URL, accessToken: String? = nil,
                      now: Date = Date(), jti: String = UUID().uuidString) throws -> String {
        try proof(method: method, url: url, accessToken: accessToken, key: .shared, now: now, jti: jti)
    }
}
