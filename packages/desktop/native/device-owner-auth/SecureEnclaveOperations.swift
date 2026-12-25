// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import CryptoKit
import Foundation
import LocalAuthentication
import Security

enum SecureEnclaveOperations {
    private struct Envelope: Codable {
        let key: Data
        let ephemeralPublicKey: Data
        let sealed: Data
    }

    private static let domain = Data("Orvlet credential hardware wrapper v1".utf8)
    private static let maxInput = 1_048_576

    private static func accessControl() throws -> SecAccessControl {
        var error: Unmanaged<CFError>?
        guard let control = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &error
        ) else {
            if let error { throw error.takeRetainedValue() }
            throw CocoaError(.featureUnsupported)
        }
        return control
    }

    private static func wrappingKey(_ secret: SharedSecret) -> SymmetricKey {
        secret.hkdfDerivedSymmetricKey(using: SHA256.self, salt: domain, sharedInfo: Data(), outputByteCount: 32)
    }

    private static func wrap(_ input: Data) throws -> Data {
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: accessControl())
        let ephemeral = P256.KeyAgreement.PrivateKey()
        let secret = try ephemeral.sharedSecretFromKeyAgreement(with: key.publicKey)
        let boxed = try AES.GCM.seal(input, using: wrappingKey(secret), authenticating: domain)
        guard let combined = boxed.combined else { throw CocoaError(.coderInvalidValue) }
        return try JSONEncoder().encode(Envelope(
            key: key.dataRepresentation, ephemeralPublicKey: ephemeral.publicKey.x963Representation, sealed: combined
        ))
    }

    private static func unwrap(_ input: Data, context: LAContext) throws -> Data {
        let envelope = try JSONDecoder().decode(Envelope.self, from: input)
        let key = try SecureEnclave.P256.KeyAgreement.PrivateKey(
            dataRepresentation: envelope.key, authenticationContext: context
        )
        let peer = try P256.KeyAgreement.PublicKey(x963Representation: envelope.ephemeralPublicKey)
        let secret = try key.sharedSecretFromKeyAgreement(with: peer)
        return try AES.GCM.open(
            AES.GCM.SealedBox(combined: envelope.sealed), using: wrappingKey(secret), authenticating: domain
        )
    }

    private static func readInput() throws -> Data {
        var input = Data()
        let stream = FileHandle.standardInput
        while let chunk = try stream.read(upToCount: min(16_384, maxInput + 1 - input.count)), !chunk.isEmpty {
            input.append(chunk)
            guard input.count <= maxInput else { throw CocoaError(.fileReadTooLarge) }
        }
        guard !input.isEmpty else { throw CocoaError(.coderInvalidValue) }
        return input
    }

    static func run(_ command: String) -> (result: String, data: Data?) {
        guard SecureEnclave.isAvailable else { return ("unavailable", nil) }
        if command == "hardware-status" { return ("available", nil) }
        let context = LAContext()
        context.touchIDAuthenticationAllowableReuseDuration = 0
        do {
            if command == "hardware-proof" {
                context.localizedReason = "verify your presence for Orvlet"
                let key = try SecureEnclave.P256.Signing.PrivateKey(
                    accessControl: accessControl(), authenticationContext: context
                )
                let nonce = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
                let signature = try key.signature(for: nonce)
                return (key.publicKey.isValidSignature(signature, for: nonce) ? "local-signature-verified" : "failed", nil)
            }
            let input = try readInput()
            if command == "hardware-wrap" {
                return ("wrapped", try wrap(input))
            }
            context.localizedReason = "unlock an Orvlet credential"
            return ("unwrapped", try unwrap(input, context: context))
        } catch {
            return ("failed", nil)
        }
    }
}
