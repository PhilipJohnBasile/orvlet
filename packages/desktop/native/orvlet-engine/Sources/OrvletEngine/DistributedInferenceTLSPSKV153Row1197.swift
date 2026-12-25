// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Dispatch
import Foundation
import Network
import Security

/// A per-peer TLS pre-shared key (TLS 1.2 PSK ciphersuite, AES-256-GCM). The Main process owns sealed persistence; this value exists
/// only for an explicitly paired worker connection (specs/orvlet-engine-distributed-inference-v153-row1197.md).
struct DistributedInferenceTLSPSK: Sendable, Equatable {
  static let byteCount = 32
  let identity: String
  let key: Data

  init(identity: String, keyHex: String) throws {
    guard Self.validIdentity(identity) else {
      throw CoreFailure(code: "invalid_input", message: "The cluster pairing identity is invalid.")
    }
    guard keyHex.utf8.count == Self.byteCount * 2,
      keyHex.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
      let key = Self.decodeHex(keyHex), key.count == Self.byteCount else {
      throw CoreFailure(code: "invalid_input", message: "A cluster pairing key must contain 64 lowercase hexadecimal characters.")
    }
    self.identity = identity
    self.key = key
  }

  private init(identity: String, key: Data) {
    self.identity = identity
    self.key = key
  }

  /// Generates a pairing key only when an explicit caller requests a new invitation.
  static func generate(identity: String) throws -> DistributedInferenceTLSPSK {
    guard validIdentity(identity) else {
      throw CoreFailure(code: "invalid_input", message: "The cluster pairing identity is invalid.")
    }
    var bytes = [UInt8](repeating: 0, count: byteCount)
    let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    guard status == errSecSuccess else {
      throw CoreFailure(code: "resource_exhausted", message: "The system random generator could not create a cluster pairing key.")
    }
    return DistributedInferenceTLSPSK(identity: identity, key: Data(bytes))
  }

  /// Render only for a user-requested pairing invitation or clipboard action.
  var invitationKey: String { key.map { String(format: "%02x", $0) }.joined() }

  var redactedIdentity: String { "cluster-pairing/\(identity)" }

  private static func validIdentity(_ identity: String) -> Bool {
    (1...128).contains(identity.utf8.count)
      && identity.utf8.allSatisfy { byte in
        (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte)
          || byte == 45 || byte == 46 || byte == 95 || byte == 58
      }
  }

  private static func decodeHex(_ value: String) -> Data? {
    var bytes = Data(capacity: value.utf8.count / 2)
    var high: UInt8?
    for scalar in value.utf8 {
      let nibble: UInt8
      switch scalar {
      case 48...57: nibble = scalar - 48
      case 97...102: nibble = scalar - 87
      default: return nil
      }
      if let previous = high {
        bytes.append(previous << 4 | nibble)
        high = nil
      } else { high = nibble }
    }
    return high == nil ? bytes : nil
  }
}

/// Creates the same authenticated TLS PSK parameters for the paired leader and worker endpoints.
enum DistributedInferenceTLSPSKV153Row1197 {
  static let applicationProtocol = "orvlet-cluster-rpc-v1"

  static func parameters(using credential: DistributedInferenceTLSPSK) -> NWParameters {
    let tls = NWProtocolTLS.Options()
    // Network.framework completes a pre-shared-key handshake only with a TLS 1.2 PSK ciphersuite;
    // a TLS 1.3 external-PSK handshake fails on both ends (errSSLHandshakeFail), verified on
    // macOS 27 by DistributedInferenceTunnelV153Row1197Tests. The suite is pinned to AES-256-GCM.
    sec_protocol_options_set_min_tls_protocol_version(tls.securityProtocolOptions, .TLSv12)
    sec_protocol_options_set_max_tls_protocol_version(tls.securityProtocolOptions, .TLSv12)
    sec_protocol_options_append_tls_ciphersuite(tls.securityProtocolOptions,
      tls_ciphersuite_t(rawValue: UInt16(TLS_PSK_WITH_AES_256_GCM_SHA384))!)
    sec_protocol_options_add_pre_shared_key(tls.securityProtocolOptions,
      dispatchData(credential.key), dispatchData(Data(credential.identity.utf8)))
    applicationProtocol.withCString {
      sec_protocol_options_add_tls_application_protocol(tls.securityProtocolOptions, $0)
    }
    let tcp = NWProtocolTCP.Options()
    tcp.noDelay = true
    let parameters = NWParameters(tls: tls, tcp: tcp)
    parameters.allowLocalEndpointReuse = false
    return parameters
  }
}

private func dispatchData(_ bytes: Data) -> dispatch_data_t {
  let value = bytes.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) in DispatchData(bytes: buffer) }
  return value as dispatch_data_t
}
