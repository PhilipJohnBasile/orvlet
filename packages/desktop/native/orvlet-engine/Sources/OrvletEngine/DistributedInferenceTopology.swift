// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import SystemConfiguration

/// Advisory diagnostics. The endpoint label comes from the plan; the interface, when known,
/// comes from local observation or positive evidence about the actual peer link.
struct DistributedPlanLink {
  enum Interface: Sendable { case wired, wifi, nonWired, thunderboltBridgeRDMA }

  let label: String
  let address: String
  var interface: Interface? = nil

  var warnings: [String] {
    var warnings: [String] = []
    if Self.isLinkLocal(address), interface != .thunderboltBridgeRDMA {
      warnings.append("\(label) uses link-local address \(address) without Thunderbolt Bridge RDMA qualification.")
    }
    switch interface {
    case .wifi:
      warnings.append("\(label)'s endpoint is on Wi-Fi. Distributed inference may be slower or less reliable.")
    case .nonWired:
      warnings.append("\(label)'s endpoint is on a non-wired interface. Distributed inference may be slower or less reliable.")
    default:
      break
    }
    return warnings
  }

  private static func isLinkLocal(_ address: String) -> Bool {
    var ipv4 = in_addr()
    if inet_pton(AF_INET, address, &ipv4) == 1 {
      return UInt32(bigEndian: ipv4.s_addr) >> 16 == 0xA9FE
    }
    var ipv6 = in6_addr()
    let host = String(address.prefix { $0 != "%" })
    guard inet_pton(AF_INET6, host, &ipv6) == 1 else { return false }
    return withUnsafeBytes(of: &ipv6) { $0[0] == 0xFE && ($0[1] & 0xC0) == 0x80 }
  }

  /// Resolve only addresses that belong to this Mac. Interface names and IP ranges cannot
  /// establish a remote rank's connection type, and a configured JACCL backend cannot prove RDMA.
  static func localInterfaces() -> [String: Interface] {
    var kinds: [String: Interface] = [:]
    for interface in SCNetworkInterfaceCopyAll() as? [SCNetworkInterface] ?? [] {
      guard let bsdName = SCNetworkInterfaceGetBSDName(interface),
        let type = SCNetworkInterfaceGetInterfaceType(interface) else { continue }
      if CFEqual(type, kSCNetworkInterfaceTypeIEEE80211) {
        kinds[bsdName as String] = .wifi
      } else if CFEqual(type, kSCNetworkInterfaceTypeBluetooth) || CFEqual(type, kSCNetworkInterfaceTypeWWAN) {
        kinds[bsdName as String] = .nonWired
      } else if CFEqual(type, kSCNetworkInterfaceTypeEthernet) {
        kinds[bsdName as String] = .wired
      }
    }

    var list: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&list) == 0, let list else { return [:] }
    defer { freeifaddrs(list) }
    var byAddress: [String: Interface] = [:]
    var cursor: UnsafeMutablePointer<ifaddrs>? = list
    while let entry = cursor {
      defer { cursor = entry.pointee.ifa_next }
      guard let kind = kinds[String(cString: entry.pointee.ifa_name)],
        let address = entry.pointee.ifa_addr,
        [sa_family_t(AF_INET), sa_family_t(AF_INET6)].contains(address.pointee.sa_family) else { continue }
      var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
      let status = getnameinfo(address, socklen_t(address.pointee.sa_len),
        &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST)
      if status == 0 {
        byAddress[String(decoding: host.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)] = kind
      }
    }
    return byAddress
  }
}

/// A compute node admitted to one Engine-owned distributed GGUF load.
struct DistributedInferenceNode: Sendable, Equatable {
  let id: String
  let displayName: String
  let address: String
  let port: Int
  let availableMemoryBytes: UInt64

  func validate() throws {
    guard !id.isEmpty, id.utf8.count <= 128, id.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }) else {
      throw failure("invalid_input", "A cluster node needs a bounded stable identifier.")
    }
    guard !displayName.isEmpty, displayName.utf8.count <= 255,
      displayName.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }) else {
      throw failure("invalid_input", "A cluster node name is invalid.")
    }
    guard (1024...65_535).contains(port) else {
      throw failure("invalid_input", "A cluster node port must be from 1024 to 65535.")
    }
    guard Self.isAllowedLocalIPv4(address) || Self.loopbackAllowedForTesting && address == "127.0.0.1" else {
      throw failure("invalid_input", "A cluster node must use a private or Tailscale IPv4 address.")
    }
    guard availableMemoryBytes > 0 else {
      throw failure("resource_pressure", "A cluster node reported no available compute memory.")
    }
  }

  /// Two Engine processes on one Mac (the row 502 loopback acceptance) may pair over 127.0.0.1 only
  /// when the process was started with ORVLET_ENGINE_CLUSTER_ALLOW_LOOPBACK=1; a shipped Engine
  /// never sets it, so a production cluster node is always a private-network address.
  static let loopbackAllowedForTesting = ProcessInfo.processInfo.environment["ORVLET_ENGINE_CLUSTER_ALLOW_LOOPBACK"] == "1"

  static func isAllowedLocalIPv4(_ address: String) -> Bool {
    let pieces = address.split(separator: ".", omittingEmptySubsequences: false)
    guard pieces.count == 4 else { return false }
    var octets: [UInt8] = []
    for piece in pieces {
      guard !piece.isEmpty, piece.count <= 3,
        piece.allSatisfy({ $0.isASCII && $0.isNumber }),
        let value = UInt8(piece), String(value) == String(piece) else { return false }
      octets.append(value)
    }
    guard octets.count == 4 else { return false }
    let first = octets[0]
    let second = octets[1]
    if first == 10 || first == 169 && second == 254 || first == 192 && second == 168 { return true }
    if first == 172 && (16...31).contains(second) { return true }
    return first == 100 && (64...127).contains(second)
  }
}

/// A deterministic, memory-weighted layer plan for llama.cpp's layer split mode.
struct DistributedInferenceLayerPlan: Sendable, Equatable {
  struct Allocation: Sendable, Equatable {
    let nodeID: String
    let firstLayer: Int
    let layerCount: Int
    let memoryShare: Double

    var endLayer: Int { firstLayer + layerCount }
  }

  let allocations: [Allocation]
  let layerCount: Int

  var memoryShares: [Float] { allocations.map { Float($0.memoryShare) } }

  /// `modelWeightBytes` (row 1197): the model's weight bytes. When given, every node's advertised
  /// memory is compared with the bytes its layers need (weights spread evenly over the layers,
  /// rounded up): a share that does not fit is moved to nodes with room, and a model the nodes cannot
  /// hold completely is refused with the unplaceable remainder named. Without it the plan only
  /// apportions layers by memory (the legacy contract kept for callers that do not know the size).
  static func make(nodes: [DistributedInferenceNode], layerCount: Int,
    modelWeightBytes: UInt64? = nil) throws -> DistributedInferenceLayerPlan {
    guard (2...8).contains(nodes.count) else {
      throw failure("invalid_input", "Distributed inference needs 2 to 8 cluster nodes, including this Mac.")
    }
    guard layerCount >= nodes.count, layerCount <= 512 else {
      throw failure("invalid_input", "The model must have at least one layer per cluster node and no more than 512 layers.")
    }
    for node in nodes { try node.validate() }
    guard Set(nodes.map(\.id)).count == nodes.count else {
      throw failure("invalid_input", "Cluster node identifiers must be unique.")
    }
    let endpoints = nodes.map { "\($0.address):\($0.port)" }
    guard Set(endpoints).count == endpoints.count else {
      throw failure("invalid_input", "Cluster nodes must use unique network endpoints.")
    }
    let total = nodes.reduce(UInt64(0)) { partial, node in
      let (sum, overflow) = partial.addingReportingOverflow(node.availableMemoryBytes)
      return overflow ? UInt64.max : sum
    }
    guard total > 0, total != UInt64.max else {
      throw failure("resource_pressure", "Cluster memory capacity overflows the supported range.")
    }

    // Reserve one layer for every admitted node, then distribute the rest by available memory.
    let remaining = layerCount - nodes.count
    let capacities = nodes.map { Double($0.availableMemoryBytes) }
    let capacityTotal = capacities.reduce(0, +)
    guard capacityTotal.isFinite, capacityTotal > 0 else {
      throw failure("resource_pressure", "Cluster memory capacity is invalid.")
    }
    let exactExtras = capacities.map { Double(remaining) * $0 / capacityTotal }
    var extras = exactExtras.map { Int($0.rounded(.down)) }
    var unassigned = remaining - extras.reduce(0, +)
    let order = exactExtras.indices.sorted { left, right in
      let leftRemainder = exactExtras[left] - Double(extras[left])
      let rightRemainder = exactExtras[right] - Double(extras[right])
      return leftRemainder == rightRemainder ? left < right : leftRemainder > rightRemainder
    }
    for index in order where unassigned > 0 {
      extras[index] += 1
      unassigned -= 1
    }
    guard unassigned == 0 else {
      throw failure("resource_pressure", "The model layer allocation could not be balanced across the cluster.")
    }
    var counts = extras.map { $0 + 1 }
    if let modelWeightBytes {
      counts = try Self.fitToCapacity(nodes: nodes, counts: counts, layerCount: layerCount, modelWeightBytes: modelWeightBytes)
    }

    var firstLayer = 0
    var allocations: [Allocation] = []
    allocations.reserveCapacity(nodes.count)
    for index in nodes.indices {
      let layerCountForNode = counts[index]
      // With a known model size llama.cpp's tensor split must follow the capacity-checked layer
      // counts, not raw memory, or it would place layers where the plan found no room.
      let share = modelWeightBytes == nil ? Double(nodes[index].availableMemoryBytes) / Double(total)
        : Double(layerCountForNode) / Double(layerCount)
      allocations.append(Allocation(nodeID: nodes[index].id, firstLayer: firstLayer,
        layerCount: layerCountForNode, memoryShare: share))
      firstLayer += layerCountForNode
    }
    guard firstLayer == layerCount else {
      throw failure("resource_pressure", "The model layer allocation did not cover every layer.")
    }
    return DistributedInferenceLayerPlan(allocations: allocations, layerCount: layerCount)
  }

  /// The bytes one layer needs when `modelWeightBytes` is spread over `layerCount` layers (rounded up).
  static func layerBytes(modelWeightBytes: UInt64, layerCount: Int) -> UInt64 {
    let layers = UInt64(max(1, layerCount))
    return modelWeightBytes / layers + (modelWeightBytes % layers == 0 ? 0 : 1)
  }

  /// Caps each node's memory-weighted layer count at the layers its memory holds and moves the excess,
  /// one layer at a time, to the node with the most room left (lowest index on ties), so the result is
  /// deterministic. Refuses when a node cannot hold one layer or the nodes together cannot hold them all.
  private static func fitToCapacity(nodes: [DistributedInferenceNode], counts: [Int], layerCount: Int,
    modelWeightBytes: UInt64) throws -> [Int] {
    guard modelWeightBytes > 0 else {
      throw failure("invalid_input", "The model's weight size must be positive to plan a placement.")
    }
    let perLayer = layerBytes(modelWeightBytes: modelWeightBytes, layerCount: layerCount)
    let capacities = nodes.map { Int(min(UInt64(layerCount), $0.availableMemoryBytes / perLayer)) }
    if let index = capacities.firstIndex(of: 0) {
      throw failure("resource_pressure",
        "Placement unavailable: cluster node \(nodes[index].id) reports \(nodes[index].availableMemoryBytes) bytes free, less than one layer of this model (\(perLayer) bytes); every paired node must hold at least one layer.")
    }
    let holdable = capacities.reduce(0, +)
    guard holdable >= layerCount else {
      let remainder = layerCount - holdable
      let (remainderBytes, overflow) = UInt64(remainder).multipliedReportingOverflow(by: perLayer)
      throw failure("resource_pressure",
        "Placement unavailable: the model needs \(modelWeightBytes) bytes for \(layerCount) layers (\(perLayer) bytes per layer), but the \(nodes.count) nodes hold only \(holdable) layers; \(remainder) layers (\(overflow ? UInt64.max : remainderBytes) bytes) cannot be placed.")
    }
    var fitted = zip(counts, capacities).map { min($0, $1) }
    var excess = layerCount - fitted.reduce(0, +)
    while excess > 0 {
      var best = -1
      for index in fitted.indices where fitted[index] < capacities[index] {
        if best < 0 || capacities[index] - fitted[index] > capacities[best] - fitted[best] { best = index }
      }
      guard best >= 0 else {
        throw failure("resource_pressure", "Placement unavailable: no cluster node has room for the remaining \(excess) layers.")
      }
      fitted[best] += 1
      excess -= 1
    }
    return fitted
  }
}

private func failure(_ code: String, _ message: String) -> CoreFailure {
  CoreFailure(code: code, message: message)
}
