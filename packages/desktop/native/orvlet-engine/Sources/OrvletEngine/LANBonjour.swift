// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import dnssd
import Foundation

/// DNS-SD (Bonjour) registrations for LAN sharing (specs/orvlet-engine-lan-sharing.md, "Bonjour").
/// Used only while the user shares; tests replace it with a recording double.
final class DNSServiceAdvertiser: ServiceAdvertising, @unchecked Sendable {
  /// Holds a registration's result handler for the C callback (released by `withdrawAll()`).
  private final class Registration {
    let onResult: @Sendable (Int32) -> Void
    init(_ onResult: @escaping @Sendable (Int32) -> Void) { self.onResult = onResult }
  }

  private let queue = DispatchQueue(label: "orvlet.engine.bonjour")
  private var references: [(reference: DNSServiceRef, context: Unmanaged<Registration>)] = []

  func advertise(_ service: AdvertisedService) throws {
    try advertise(service) { _ in }
  }

  /// Registers the service; `onResult` receives each DNS-SD result on the advertiser's queue: 0 once
  /// registered, -65570 while macOS has not allowed this app on the local network, and so on
  /// (specs/orvlet-engine-lan-sharing.md, "Registration results").
  func advertise(_ service: AdvertisedService, onResult: @escaping @Sendable (Int32) -> Void) throws {
    let record = Self.txtRecord(service.txt)
    let context = Unmanaged.passRetained(Registration(onResult))
    var reference: DNSServiceRef?
    let callback: DNSServiceRegisterReply = { _, _, errorCode, _, _, _, context in
      guard let context else { return }
      Unmanaged<Registration>.fromOpaque(context).takeUnretainedValue().onResult(errorCode)
    }
    let error = record.withUnsafeBytes { bytes in
      DNSServiceRegister(&reference, 0, service.interfaceIndex, service.name, service.type, nil, nil,
        service.port.bigEndian, UInt16(bytes.count), bytes.baseAddress, callback, context.toOpaque())
    }
    guard error == kDNSServiceErr_NoError, let reference else {
      context.release()
      throw BonjourRegistrationFailure(type: service.type, code: Int32(error))
    }
    queue.sync {
      DNSServiceSetDispatchQueue(reference, queue)
      references.append((reference, context))
    }
  }

  /// Removes every registration; no result arrives after it returns.
  func withdrawAll() {
    queue.sync {
      for registration in references {
        DNSServiceRefDeallocate(registration.reference)
        registration.context.release()
      }
      references.removeAll()
    }
  }

  /// DNS-SD TXT format: each `key=value` prefixed by its length (at most 255 bytes).
  static func txtRecord(_ entries: [String: String]) -> Data {
    var data = Data()
    for (key, value) in entries.sorted(by: { $0.key < $1.key }) {
      let entry = Array("\(key)=\(value)".utf8.prefix(255))
      data.append(UInt8(entry.count))
      data.append(contentsOf: entry)
    }
    return data
  }
}
