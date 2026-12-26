import CryptoKit
import Foundation

/// Unscrambles what Bodo sends through Apple. The other side is `encryptPush` in src/server/push.ts,
/// the same as for browsers: RFC 8291. Only this phone has the key.
struct PushKeys: Sendable {
    let privateKey: P256.KeyAgreement.PrivateKey
    let auth: Data

    enum Failure: Error { case notSealed }

    init() {
        privateKey = P256.KeyAgreement.PrivateKey()
        auth = SymmetricKey(size: .bits128).withUnsafeBytes { Data($0) }
    }

    init(privateKey: Data, auth: Data) throws {
        self.privateKey = try P256.KeyAgreement.PrivateKey(rawRepresentation: privateKey)
        self.auth = auth
    }

    var publicKey: Data { privateKey.publicKey.x963Representation }

    func open(_ sealed: Data) throws -> Data {
        let sealed = Data(sealed)
        // A salt, the size of a record, and the sender's public key with its length in front
        guard sealed.count > 86 + 16, sealed[20] == 65 else { throw Failure.notSealed }
        let salt = sealed[0..<16]
        let sender = sealed[21..<86]
        let shared = try privateKey.sharedSecretFromKeyAgreement(with: .init(x963Representation: sender))
        let secret = shared.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: auth,
            sharedInfo: Data("WebPush: info\0".utf8) + publicKey + sender,
            outputByteCount: 32
        )
        func derive(_ info: String, _ bytes: Int) -> SymmetricKey {
            HKDF<SHA256>.deriveKey(inputKeyMaterial: secret, salt: salt, info: Data(info.utf8), outputByteCount: bytes)
        }
        let nonce = try derive("Content-Encoding: nonce\0", 12).withUnsafeBytes { try AES.GCM.Nonce(data: Data($0)) }
        let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: sealed[86..<(sealed.count - 16)], tag: sealed.suffix(16))
        let padded = try AES.GCM.open(box, using: derive("Content-Encoding: aes128gcm\0", 16))
        // The text ends at the last 2, with only zeros after it
        guard let end = padded.lastIndex(where: { $0 != 0 }), padded[end] == 2 else { throw Failure.notSealed }
        return Data(padded[..<end])
    }
}

// MARK: Kept on this phone

extension PushKeys {
    /// The app and its notification helper read the same one, also while the phone is locked.
    private static var query: [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: "push",
            kSecAttrAccessGroup: Store.group,
        ]
    }

    static func saved() -> PushKeys? {
        var found: CFTypeRef?
        let status = SecItemCopyMatching(query.merging([kSecReturnData: true]) { $1 } as CFDictionary, &found)
        guard status == errSecSuccess, let data = found as? Data, data.count == 48 else { return nil }
        return try? PushKeys(privateKey: data.prefix(32), auth: data.suffix(16))
    }

    static func savedOrNew() throws -> PushKeys {
        if let saved = saved() { return saved }
        let keys = PushKeys()
        SecItemDelete(query as CFDictionary)
        let status = SecItemAdd(
            query.merging([
                kSecValueData: keys.privateKey.rawRepresentation + keys.auth,
                kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ]) { $1 } as CFDictionary, nil)
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
        return keys
    }
}
