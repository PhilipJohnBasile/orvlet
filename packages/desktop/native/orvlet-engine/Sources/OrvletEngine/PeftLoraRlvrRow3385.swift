// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the live LoRA overlay admission, harness registry,
// RLVR trajectory/manifest validation, RLVR ledger and safetensors shape
// reader in `packages/shared/src/wave-a3/peft-lora-overlay-and-rlvr.ts`
// (rows 3385/3397). No networking or I/O. Untrusted admission inputs are
// JSON values, mirroring the TS `unknown`-typed contract surface; typed
// structs carry the admitted base/adapter shapes.

import Foundation

enum PeftJSONValue3385: Equatable, Sendable {
  case null
  case bool(Bool)
  case number(Double)
  case string(String)
  case array([PeftJSONValue3385])
  case object([String: PeftJSONValue3385])
}

private func peftAsRecord3385(_ value: PeftJSONValue3385?) -> [String: PeftJSONValue3385]? {
  guard case .object(let record)? = value else { return nil }
  return record
}

private func peftString3385(_ value: PeftJSONValue3385?) -> String? {
  guard case .string(let string)? = value else { return nil }
  return string
}

private func peftBool3385(_ value: PeftJSONValue3385?) -> Bool? {
  guard case .bool(let flag)? = value else { return nil }
  return flag
}

private func peftArray3385(_ value: PeftJSONValue3385?) -> [PeftJSONValue3385]? {
  guard case .array(let items)? = value else { return nil }
  return items
}

private func peftFail3385(_ message: String) -> CoreFailure {
  CoreFailure(code: "invalid_input", message: message)
}

private func peftRequire3385(_ condition: Bool, _ message: String) throws {
  if !condition { throw peftFail3385(message) }
}

private func peftIsSafeInt3385(_ number: Double, _ minimum: Int = 0) -> Bool {
  number.isFinite && number == number.rounded() && number >= Double(minimum)
    && number <= 9_007_199_254_740_991
}

private func peftPositive3385(_ value: Double) -> Bool {
  value.isFinite && value > 0
}

private func peftDigest3385(_ value: String) throws -> String {
  try peftRequire3385(
    value.count == 64 && value.allSatisfy { ("0"..."9").contains($0) || ("a"..."f").contains($0) },
    "Expected SHA-256 digest")
  return value
}

private func peftCheckedMul3385(_ a: Int, _ b: Int) throws -> Int {
  let (result, overflow) = a.multipliedReportingOverflow(by: b)
  guard !overflow else { throw peftFail3385("Invalid tensor extent") }
  return result
}

struct ModuleShape3385: Equatable, Sendable {
  let output: Int
  let input: Int
}

struct FrozenBase3385: Equatable, Sendable {
  let hash: String
  let quantization: String
  let modules: [String: ModuleShape3385]
}

struct LoraTensor3385: Equatable, Sendable {
  let a: [Int]
  let b: [Int]
}

struct PeftAdapter3385: Equatable, Sendable {
  let hash: String
  let baseHash: String
  let peftType: String
  let r: Int
  let loraAlpha: Double
  let targetModules: [String]
  let merge: Bool
  let requantize: Bool
  let tensors: [String: LoraTensor3385]
}

struct AdmittedOverlay3385: Equatable, Sendable {
  let modelId: String
  let baseHash: String
  let adapterHash: String
  let scale: Double
  let disabled: [String]
}

func admitOverlay3385(_ base: FrozenBase3385, _ adapter: PeftAdapter3385) throws -> AdmittedOverlay3385 {
  let baseHash = try peftDigest3385(base.hash)
  let adapterHash = try peftDigest3385(adapter.hash)
  try peftRequire3385(baseHash == adapter.baseHash && baseHash != adapterHash, "Checkpoint lineage mismatch")
  try peftRequire3385(
    ["oQ", "oQh", "affine4", "affine6", "affine8"].contains(base.quantization),
    "Unsupported MLX base")
  try peftRequire3385(
    adapter.peftType == "LORA" && !adapter.merge && !adapter.requantize,
    "Live LoRA required")
  try peftRequire3385(
    adapter.r > 0 && peftPositive3385(adapter.loraAlpha),
    "Invalid LoRA scaling")
  let names = Set(adapter.targetModules)
  try peftRequire3385(
    !adapter.targetModules.isEmpty && names.count == adapter.targetModules.count,
    "Invalid LoRA targets")
  var matched = Set<String>()
  for name in names {
    try peftRequire3385(!name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, "Invalid target name")
    let targets = base.modules.filter { $0.key == name || $0.key.hasSuffix("." + name) }
    try peftRequire3385(!targets.isEmpty, "Unmatched LoRA target")
    for (path, shape) in targets {
      try peftRequire3385(min(shape.output, shape.input) >= adapter.r, "Invalid base shape")
      guard let tensor = adapter.tensors[path] else {
        throw peftFail3385("Incompatible LoRA tensors")
      }
      try peftRequire3385(
        tensor.a.count == 2 && tensor.b.count == 2
          && tensor.a[0] == adapter.r && tensor.a[1] == shape.input
          && tensor.b[0] == shape.output && tensor.b[1] == adapter.r,
        "Incompatible LoRA tensors")
      try peftRequire3385(!matched.contains(path), "Overlapping LoRA targets")
      matched.insert(path)
    }
  }
  try peftRequire3385(matched.count == adapter.tensors.count, "Unbound or overlapping LoRA tensors")
  return AdmittedOverlay3385(
    modelId: baseHash + "/" + adapterHash,
    baseHash: baseHash,
    adapterHash: adapterHash,
    scale: adapter.loraAlpha / Double(adapter.r),
    disabled: ["DFlash", "VLM-MTP", "expert-offload"])
}

enum Harness3385: String, Equatable, Sendable, Hashable {
  case openCode = "OpenCode"
  case claudeCode = "Claude Code"
  case codex = "Codex"
}

struct HarnessProfile3385: Equatable, Sendable {
  let harness: Harness3385
  let base: FrozenBase3385
  let adapter: PeftAdapter3385
  let multiplier: Double
}

struct HarnessRoute3385: Equatable, Sendable {
  let modelId: String
  let scale: Double
}

func harnessRegistry3385(_ profiles: [HarnessProfile3385]) throws -> (Harness3385) throws -> HarnessRoute3385 {
  var routes: [Harness3385: HarnessRoute3385] = [:]
  for profile in profiles {
    try peftRequire3385(routes[profile.harness] == nil, "Ambiguous harness route")
    let overlay = try admitOverlay3385(profile.base, profile.adapter)
    let scale = profile.multiplier * overlay.scale
    try peftRequire3385(peftPositive3385(scale), "Invalid profile scale")
    routes[profile.harness] = HarnessRoute3385(modelId: overlay.modelId, scale: scale)
  }
  return { harness in
    guard let route = routes[harness] else { throw peftFail3385("Unknown harness profile") }
    return route
  }
}

enum RlvrSplit3385: String, Equatable, Sendable {
  case train
  case holdout
}

struct RlvrTrajectory3385: Equatable, Sendable {
  let trajectory: String
  let repository: String
  let checkpoint: String
  let split: RlvrSplit3385
  let sanitized: Bool
  let license: String
}

private func peftExactKeys3385(_ input: PeftJSONValue3385, _ keys: [String], _ label: String)
  throws -> [String: PeftJSONValue3385] {
  guard let record = peftAsRecord3385(input) else { throw peftFail3385("Invalid \(label)") }
  try peftRequire3385(
    record.count == keys.count && keys.allSatisfy { record[$0] != nil },
    "Invalid \(label) fields")
  return record
}

func parseRlvrTrajectory3385(_ input: PeftJSONValue3385) throws -> RlvrTrajectory3385 {
  let record = try peftExactKeys3385(
    input, ["trajectory", "repository", "checkpoint", "split", "sanitized", "license"],
    "RLVR trajectory")
  guard let splitRaw = peftString3385(record["split"]), let split = RlvrSplit3385(rawValue: splitRaw) else {
    throw peftFail3385("Invalid trajectory split")
  }
  try peftRequire3385(
    peftBool3385(record["sanitized"]) == true && peftString3385(record["license"]) == "Apache-2.0",
    "Unqualified trajectory provenance")
  guard let trajectory = peftString3385(record["trajectory"]),
        let repository = peftString3385(record["repository"]),
        let checkpoint = peftString3385(record["checkpoint"]) else {
    throw peftFail3385("Expected SHA-256 digest")
  }
  return RlvrTrajectory3385(
    trajectory: try peftDigest3385(trajectory),
    repository: try peftDigest3385(repository),
    checkpoint: try peftDigest3385(checkpoint),
    split: split,
    sanitized: true,
    license: "Apache-2.0")
}

struct VerifiedAdapterManifest3385: Equatable, Sendable {
  let modelId: String
  let baseHash: String
  let adapterHash: String
  let scale: Double
}

func verifyAdapterManifest3385(_ input: PeftJSONValue3385, _ base: FrozenBase3385, _ adapter: PeftAdapter3385)
  throws -> VerifiedAdapterManifest3385 {
  let record = try peftExactKeys3385(
    input, ["baseHash", "adapterHash", "license", "peft_type", "merge", "requantize"],
    "adapter manifest")
  try peftRequire3385(
    peftString3385(record["license"]) == "Apache-2.0" && peftString3385(record["peft_type"]) == "LORA",
    "Unqualified adapter manifest")
  try peftRequire3385(
    peftBool3385(record["merge"]) == false && peftBool3385(record["requantize"]) == false,
    "Live LoRA required")
  guard let baseHash = peftString3385(record["baseHash"]),
        let adapterHash = peftString3385(record["adapterHash"]) else {
    throw peftFail3385("Expected SHA-256 digest")
  }
  let verifiedBaseHash = try peftDigest3385(baseHash)
  let verifiedAdapterHash = try peftDigest3385(adapterHash)
  try peftRequire3385(
    verifiedBaseHash == base.hash && verifiedAdapterHash == adapter.hash,
    "Adapter manifest lineage mismatch")
  let overlay = try admitOverlay3385(base, adapter)
  return VerifiedAdapterManifest3385(
    modelId: overlay.modelId, baseHash: overlay.baseHash,
    adapterHash: overlay.adapterHash, scale: overlay.scale)
}

struct RewardEvidence3385: Equatable, Sendable {
  let trajectory: String
  let checkpoint: String
  let verifierReceipt: String
  let method: String
  let kind: String
  let score: Double
}

struct QualifyEvidence3385: Equatable, Sendable {
  let adapterHash: String
  let baseHash: String
  let kl: Double
  let claimCapsule: String
}

struct Promotion3385: Equatable, Sendable {
  let modelId: String
  let claimCapsule: String
  let stage: String
}

final class RlvrLedger3385 {
  private var rollouts: [String: RlvrTrajectory3385] = [:]
  private var rewards: [String: RewardEvidence3385] = [:]
  private var receipts = Set<String>()
  private var repositories: [String: RlvrSplit3385] = [:]
  private let baseHash: String
  private let maxKl: Double
  private let minHoldout: Double
  private var candidate: AdmittedOverlay3385?
  private var capsule: String?
  private var phase: String = "collecting"

  init(baseHash: String, maxKl: Double, minHoldout: Double) throws {
    self.baseHash = try peftDigest3385(baseHash)
    try peftRequire3385(
      maxKl.isFinite && maxKl >= 0 && peftPositive3385(minHoldout) && minHoldout <= 1,
      "Invalid qualification gates")
    self.maxKl = maxKl
    self.minHoldout = minHoldout
  }

  func admit(_ rollout: RlvrTrajectory3385) throws {
    let training = rollout.split == .train
    try peftRequire3385(
      phase == (training ? "collecting" : "candidate"),
      "Invalid rollout stage")
    try peftRequire3385(
      rollout.checkpoint == (training ? baseHash : (candidate?.adapterHash ?? "")),
      "Wrong rollout checkpoint")
    _ = try peftDigest3385(rollout.trajectory)
    _ = try peftDigest3385(rollout.repository)
    try peftRequire3385(rollout.sanitized && rollout.license == "Apache-2.0", "Unqualified provenance")
    try peftRequire3385(rollouts[rollout.trajectory] == nil, "Duplicate trajectory")
    if let existing = repositories[rollout.repository] {
      try peftRequire3385(existing == rollout.split, "Repository split leakage")
    }
    repositories[rollout.repository] = rollout.split
    rollouts[rollout.trajectory] = rollout
  }

  func reward(_ receipt: String, resolve: (String) -> RewardEvidence3385?) throws {
    _ = try peftDigest3385(receipt)
    guard let evidence = resolve(receipt) else {
      throw peftFail3385("Missing executed reward evidence")
    }
    try peftRequire3385(
      evidence.method == "executed" && evidence.verifierReceipt == receipt,
      "Missing executed reward evidence")
    guard let rollout = rollouts[evidence.trajectory] else {
      throw peftFail3385("Unbound reward")
    }
    try peftRequire3385(evidence.checkpoint == rollout.checkpoint, "Unbound reward")
    try peftRequire3385(
      rewards[evidence.trajectory] == nil && !receipts.contains(receipt),
      "Duplicate reward")
    try peftRequire3385(evidence.kind == "graded" || evidence.kind == "binary", "Unknown reward type")
    try peftRequire3385(
      evidence.score.isFinite && evidence.score >= 0 && evidence.score <= 1,
      "Invalid graded reward")
    try peftRequire3385(evidence.kind != "binary" || evidence.score == evidence.score.rounded(),
                        "Invalid binary reward")
    rewards[evidence.trajectory] = evidence
    receipts.insert(receipt)
  }

  func freeze(_ base: FrozenBase3385, _ adapter: PeftAdapter3385, license: String) throws {
    try peftRequire3385(
      phase == "collecting" && !rollouts.isEmpty && rewards.count == rollouts.count,
      "Incomplete training ledger")
    try peftRequire3385(base.hash == baseHash && license == "Apache-2.0", "Invalid adapter lineage or license")
    candidate = try admitOverlay3385(base, adapter)
    phase = "candidate"
  }

  func qualify(_ evidence: QualifyEvidence3385) throws {
    try peftRequire3385(
      phase == "candidate" && evidence.adapterHash == (candidate?.adapterHash ?? "")
        && evidence.baseHash == baseHash,
      "Wrong qualification lineage")
    try peftRequire3385(
      evidence.kl.isFinite && evidence.kl >= 0 && evidence.kl <= maxKl,
      "KL drift exceeds gate")
    let holdouts = rollouts.values.filter { $0.split == .holdout }
    try peftRequire3385(!holdouts.isEmpty && rewards.count == rollouts.count, "Incomplete unseen holdout")
    let mean = holdouts.reduce(0.0) { $0 + (rewards[$1.trajectory]?.score ?? 0) } / Double(holdouts.count)
    try peftRequire3385(mean >= minHoldout, "Holdout below threshold")
    capsule = try peftDigest3385(evidence.claimCapsule)
    phase = "qualified"
  }

  func promote() throws -> Promotion3385 {
    guard phase == "qualified", let candidate, let capsule else {
      throw peftFail3385("Overlay requires qualification")
    }
    phase = "promoted"
    return Promotion3385(modelId: candidate.modelId, claimCapsule: capsule, stage: phase)
  }
}

func readLoraTensorShapes3385(_ header: PeftJSONValue3385, _ payloadBytes: Int)
  throws -> [String: LoraTensor3385] {
  guard let record = peftAsRecord3385(header) else { throw peftFail3385("Invalid tensor header") }
  try peftRequire3385(payloadBytes > 0, "Empty tensor payload")
  guard let regex = try? NSRegularExpression(pattern: #"^base_model\.model\.(.+)\.lora_([AB])\.weight$"#, options: []) else {
    throw peftFail3385("Unsupported LoRA tensor")
  }
  var ranges: [(Int, Int)] = []
  var pairs: [String: (a: [Int]?, b: [Int]?)] = [:]
  for (key, value) in record {
    if key == "__metadata__" { continue }
    let nsKey = key as NSString
    guard let match = regex.firstMatch(in: key, range: NSRange(location: 0, length: nsKey.length)),
          match.numberOfRanges == 3 else {
      throw peftFail3385("Unsupported LoRA tensor")
    }
    let name = nsKey.substring(with: match.range(at: 1))
    let side = nsKey.substring(with: match.range(at: 2))
    guard let entry = peftAsRecord3385(value) else { throw peftFail3385("Unsupported LoRA tensor") }
    guard let dtype = peftString3385(entry["dtype"]),
          ["F16", "BF16", "F32"].contains(dtype) else {
      throw peftFail3385("Invalid tensor dtype or shape")
    }
    guard let shapeValues = peftArray3385(entry["shape"]), shapeValues.count == 2 else {
      throw peftFail3385("Invalid tensor dtype or shape")
    }
    var shape: [Int] = []
    for item in shapeValues {
      guard case .number(let number) = item, peftIsSafeInt3385(number, 1) else {
        throw peftFail3385("Invalid tensor dtype or shape")
      }
      shape.append(Int(number))
    }
    guard let offsetValues = peftArray3385(entry["data_offsets"]), offsetValues.count == 2 else {
      throw peftFail3385("Invalid tensor extent")
    }
    var offsets: [Int] = []
    for item in offsetValues {
      guard case .number(let number) = item, peftIsSafeInt3385(number) else {
        throw peftFail3385("Invalid tensor extent")
      }
      offsets.append(Int(number))
    }
    let bytes = dtype == "F32" ? 4 : 2
    let cells = try peftCheckedMul3385(shape[0], shape[1])
    let expected = try peftCheckedMul3385(cells, bytes)
    try peftRequire3385(
      offsets[0] >= 0 && offsets[1] <= payloadBytes && offsets[1] - offsets[0] == expected,
      "Invalid tensor extent")
    ranges.append((offsets[0], offsets[1]))
    var pair = pairs[name] ?? (a: nil, b: nil)
    if side == "A" { pair.a = shape } else { pair.b = shape }
    pairs[name] = pair
  }
  var end = 0
  for range in ranges.sorted(by: { $0.0 < $1.0 }) {
    try peftRequire3385(range.0 == end, "Overlapping or missing tensor bytes")
    end = range.1
  }
  try peftRequire3385(end == payloadBytes, "Unclaimed tensor payload")
  var tensors: [String: LoraTensor3385] = [:]
  for (name, pair) in pairs {
    guard let a = pair.a, let b = pair.b else { throw peftFail3385("Incomplete LoRA pair") }
    tensors[name] = LoraTensor3385(a: a, b: b)
  }
  return tensors
}

func applyLoraOverlay3385(_ baseOutput: [Double], _ x: [Double], _ a: [[Double]], _ b: [[Double]],
                          _ scale: Double) throws -> [Double] {
  try peftRequire3385(
    !x.isEmpty && !a.isEmpty && !b.isEmpty && baseOutput.count == b.count && peftPositive3385(scale),
    "Invalid forward geometry")
  func product(_ row: [Double], _ vector: [Double]) throws -> Double {
    try peftRequire3385(row.count == vector.count, "Invalid matrix width")
    var total = 0.0
    for index in row.indices { total += row[index] * vector[index] }
    try peftRequire3385(total.isFinite, "Invalid matrix product")
    return total
  }
  let latent = try a.map { try product($0, x) }
  var result: [Double] = []
  for index in b.indices {
    let projected = try product(b[index], latent)
    let value = baseOutput[index] + scale * projected
    try peftRequire3385(value.isFinite, "Invalid overlay output")
    result.append(value)
  }
  return result
}
