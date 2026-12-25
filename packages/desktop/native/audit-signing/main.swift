// Secure Enclave P-256 signer for the audit log (specs/audit-log-secure-enclave-v153.md).
//
// One JSON request on stdin, one JSON answer on stdout:
//   {"operation":"create"}                            -> publicKeyX963, keyBlob
//   {"operation":"sign","keyBlob":"…","hashHex":"…"}  -> publicKeyX963, signature (DER, base64)
//
// The private key is generated inside the Secure Enclave and never leaves it. `keyBlob` is CryptoKit's
// `dataRepresentation`: an opaque blob only this Mac's Secure Enclave can use. No Keychain item is
// created and the key needs no user presence, so this helper never shows a prompt.
import CryptoKit
import Foundation
import Security

private let backend = "secure-enclave-p256"

private enum HelperError: Error {
    case invalidRequest
    case hardwareUnavailable
    case keyUnavailable
    case signingUnavailable
}

private func writeResponse(_ value: [String: Any]) -> Never {
    do {
        var data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        data.append(0x0A)
        FileHandle.standardOutput.write(data)
    } catch {
        FileHandle.standardOutput.write(Data("{\"errorCode\":\"response-encoding-failed\",\"ok\":false}\n".utf8))
    }
    exit(0)
}

private func createKey() throws -> SecureEnclave.P256.Signing.PrivateKey {
    var accessError: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(
        kCFAllocatorDefault,
        kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        [.privateKeyUsage],
        &accessError
    ) else {
        throw HelperError.keyUnavailable
    }
    do {
        return try SecureEnclave.P256.Signing.PrivateKey(compactRepresentable: false, accessControl: access)
    } catch {
        throw HelperError.keyUnavailable
    }
}

private func restoreKey(_ request: [String: Any]) throws -> SecureEnclave.P256.Signing.PrivateKey {
    guard let text = request["keyBlob"] as? String,
          text.count <= 4_096,
          let blob = Data(base64Encoded: text),
          !blob.isEmpty
    else {
        throw HelperError.invalidRequest
    }
    do {
        return try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob)
    } catch {
        // A blob from another Mac, another key or a changed one: the Secure Enclave refuses it.
        throw HelperError.keyUnavailable
    }
}

private func digestBytes(_ hex: String) throws -> Data {
    guard hex.count == 64, hex.allSatisfy({ $0.isHexDigit }) else { throw HelperError.invalidRequest }
    var result = Data(capacity: 32)
    var index = hex.startIndex
    while index < hex.endIndex {
        let next = hex.index(index, offsetBy: 2)
        guard let byte = UInt8(hex[index..<next], radix: 16) else { throw HelperError.invalidRequest }
        result.append(byte)
        index = next
    }
    return result
}

private func handle(_ request: [String: Any]) throws -> [String: Any] {
    guard let operation = request["operation"] as? String else { throw HelperError.invalidRequest }
    guard SecureEnclave.isAvailable else { throw HelperError.hardwareUnavailable }
    switch operation {
    case "create":
        let key = try createKey()
        return [
            "ok": true,
            "backend": backend,
            "operation": operation,
            "publicKeyX963": key.publicKey.x963Representation.base64EncodedString(),
            "keyBlob": key.dataRepresentation.base64EncodedString(),
        ]
    case "sign":
        guard let hashHex = request["hashHex"] as? String else { throw HelperError.invalidRequest }
        let digest = try digestBytes(hashHex)
        let key = try restoreKey(request)
        let signature: P256.Signing.ECDSASignature
        do {
            // ECDSA P-256 with SHA-256 over the 32 entry-hash bytes.
            signature = try key.signature(for: digest)
        } catch {
            throw HelperError.signingUnavailable
        }
        return [
            "ok": true,
            "backend": backend,
            "operation": operation,
            "publicKeyX963": key.publicKey.x963Representation.base64EncodedString(),
            "signature": signature.derRepresentation.base64EncodedString(),
        ]
    default:
        throw HelperError.invalidRequest
    }
}

private func publicErrorCode(_ error: Error) -> String {
    switch error {
    case HelperError.invalidRequest: return "invalid-request"
    case HelperError.hardwareUnavailable: return "hardware-unavailable"
    case HelperError.keyUnavailable: return "secure-key-unavailable"
    case HelperError.signingUnavailable: return "signing-unavailable"
    default: return "operation-failed"
    }
}

let input = FileHandle.standardInput.readDataToEndOfFile()
do {
    guard input.count <= 16_384,
          let request = try JSONSerialization.jsonObject(with: input) as? [String: Any]
    else {
        throw HelperError.invalidRequest
    }
    writeResponse(try handle(request))
} catch {
    writeResponse(["ok": false, "errorCode": publicErrorCode(error)])
}
