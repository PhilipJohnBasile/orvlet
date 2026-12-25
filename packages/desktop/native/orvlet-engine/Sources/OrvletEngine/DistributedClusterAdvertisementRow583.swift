// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Dispatch
import Foundation
import dnssd

// Bonjour advertisement of a GGUF cluster worker (row 583,
// specs/orvlet-engine-cluster-discovery-v153-row-583.md, "Cluster workers").
//
// `cluster-worker --advertise <name>` registers `_orvlet-cluster._tcp` for the paired TLS PSK
// listener, scoped to the one interface that listener is bound to: the interface that owns the
// private address, or mDNSResponder's local-only interface for the 127.0.0.1 test mode, so a
// loopback worker is never announced on a network. The record carries public facts only (protocol,
// authentication scheme, pairing identity, listen address); the pairing key never leaves the
// process. Discovery fills an endpoint; it never authorizes a leader, which still needs the key.

enum ClusterWorkerAdvertisement {
  static let serviceType = "_orvlet-cluster._tcp"
  static let protocolName = "llama-rpc"
  static let authentication = "tls-psk"
  static let recordVersion = "1"

  /// The TXT entries in a fixed order. Every value is validated before this is called.
  static func txtEntries(identity: String, address: String) -> [(String, String)] {
    [("proto", protocolName), ("auth", authentication), ("v", recordVersion), ("identity", identity), ("addr", address)]
  }

  /// DNS-SD TXT wire format: each entry is one length byte then `key=value` (at most 255 bytes).
  static func txtRecord(identity: String, address: String) throws -> Data {
    var record = Data()
    for (key, value) in txtEntries(identity: identity, address: address) {
      let entry = Data("\(key)=\(value)".utf8)
      guard entry.count <= 255 else {
        throw CoreFailure(code: "invalid_input", message: "A cluster advertisement value is too long.")
      }
      record.append(UInt8(entry.count))
      record.append(entry)
    }
    return record
  }

  /// A Bonjour instance name: 1–63 bytes of printable text.
  static func validateName(_ name: String) throws {
    guard (1...63).contains(name.utf8.count),
      name.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }) else {
      throw CoreFailure(code: "invalid_input", message: "--advertise needs a name of 1 to 63 printable bytes.")
    }
  }

  /// The interface to announce on: local-only for 127.0.0.1, else the interface owning `address`.
  static func interfaceIndex(for address: String) throws -> UInt32 {
    if address == "127.0.0.1" { return kDNSServiceInterfaceIndexLocalOnly }
    var target = in_addr()
    guard inet_pton(AF_INET, address, &target) == 1 else {
      throw CoreFailure(code: "invalid_input", message: "The cluster listen address is invalid.")
    }
    var list: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&list) == 0, let first = list else {
      throw CoreFailure(code: "provider_failure", message: "This Mac's network interfaces could not be read.")
    }
    defer { freeifaddrs(list) }
    var cursor: UnsafeMutablePointer<ifaddrs>? = first
    while let entry = cursor {
      defer { cursor = entry.pointee.ifa_next }
      guard let socketAddress = entry.pointee.ifa_addr, socketAddress.pointee.sa_family == sa_family_t(AF_INET) else { continue }
      let matches = socketAddress.withMemoryRebound(to: sockaddr_in.self, capacity: 1) {
        $0.pointee.sin_addr.s_addr == target.s_addr
      }
      if matches {
        let index = if_nametoindex(entry.pointee.ifa_name)
        if index > 0 { return index }
      }
    }
    throw CoreFailure(code: "invalid_input", message: "No interface of this Mac owns \(address); nothing was advertised.")
  }

  /// A live registration; `stop()` (or process exit) withdraws it.
  final class Registration: @unchecked Sendable {
    private var reference: DNSServiceRef?
    private let lock = NSLock()

    fileprivate init(reference: DNSServiceRef) { self.reference = reference }

    func stop() {
      let current = lock.withLock { () -> DNSServiceRef? in defer { reference = nil }; return reference }
      if let current { DNSServiceRefDeallocate(current) }
    }

    deinit { stop() }
  }

  static let queue = DispatchQueue(label: "orvlet.cluster-worker.advertisement")

  /// Registers the worker's paired listener. Fails (and announces nothing) when mDNSResponder refuses.
  static func register(name: String, address: String, port: Int, identity: String) throws -> Registration {
    try validateName(name)
    guard (1024...65_535).contains(port) else {
      throw CoreFailure(code: "invalid_input", message: "A cluster node port must be from 1024 to 65535.")
    }
    let interface = try interfaceIndex(for: address)
    let record = try txtRecord(identity: identity, address: address)
    var reference: DNSServiceRef?
    let status = record.withUnsafeBytes { bytes in
      DNSServiceRegister(&reference, 0, interface, name, serviceType, "local.", nil, UInt16(port).bigEndian,
        UInt16(record.count), bytes.baseAddress, { _, _, _, _, _, _, _ in }, nil)
    }
    guard status == kDNSServiceErr_NoError, let reference else {
      throw CoreFailure(code: "provider_failure", message: "Bonjour refused the cluster advertisement (\(status)).")
    }
    guard DNSServiceSetDispatchQueue(reference, queue) == kDNSServiceErr_NoError else {
      DNSServiceRefDeallocate(reference)
      throw CoreFailure(code: "provider_failure", message: "Bonjour could not schedule the cluster advertisement.")
    }
    return Registration(reference: reference)
  }
}
