// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the speculative-parity receipt, integer-round
// floor telemetry, lazy layerwise load planner, cross-bitwidth SpecDec
// curve audit, Metal turn-token ABI and two-process co-residency hygiene
// checks in `packages/shared/src/wave-a/learned-spec-and-metal-laws.ts`
// (row 3423), including the `percentile` and FM70 cap dependencies. No
// networking or I/O. Admission inputs are JSON values, mirroring the TS
// zod contract surface; turn-token bytes arrive as a JSON array of byte
// values. Invalid inputs fail closed with a code, never by throwing.

import Foundation

enum MetalJSONValue3423: Equatable, Sendable {
  case null
  case bool(Bool)
  case number(Double)
  case string(String)
  case array([MetalJSONValue3423])
  case object([String: MetalJSONValue3423])
}

private func metalRecord3423(_ value: MetalJSONValue3423?) -> [String: MetalJSONValue3423]? {
  guard case .object(let record)? = value else { return nil }
  return record
}

private func metalString3423(_ value: MetalJSONValue3423?) -> String? {
  guard case .string(let string)? = value else { return nil }
  return string
}

private func metalBool3423(_ value: MetalJSONValue3423?) -> Bool? {
  guard case .bool(let flag)? = value else { return nil }
  return flag
}

private func metalArray3423(_ value: MetalJSONValue3423?) -> [MetalJSONValue3423]? {
  guard case .array(let items)? = value else { return nil }
  return items
}

private func metalNumber3423(_ value: MetalJSONValue3423?) -> Double? {
  guard case .number(let number)? = value else { return nil }
  return number
}

private func metalStrict3423(_ value: MetalJSONValue3423?, _ keys: [String]) -> [String: MetalJSONValue3423]? {
  guard let record = metalRecord3423(value), record.count == keys.count,
        keys.allSatisfy({ record[$0] != nil }) else { return nil }
  return record
}

private func metalCount3423(_ value: MetalJSONValue3423?, _ minimum: Int = 0, _ maximum: Int = 9_007_199_254_740_991) -> Int? {
  guard let number = metalNumber3423(value), number.isFinite, number == number.rounded(),
        number >= Double(minimum), number <= Double(maximum) else { return nil }
  return Int(number)
}

private func metalDuration3423(_ value: MetalJSONValue3423?) -> Double? {
  guard let number = metalNumber3423(value), number.isFinite, number >= 0,
        number <= 9_007_199_254_740_991 else { return nil }
  return number
}

private func metalPositiveMs3423(_ value: MetalJSONValue3423?) -> Double? {
  guard let number = metalDuration3423(value), number > 0 else { return nil }
  return number
}

private func metalCaseId3423(_ value: MetalJSONValue3423?) -> String? {
  guard let string = metalString3423(value), !string.isEmpty, string.count <= 256 else { return nil }
  return string
}

private func metalSha2563423(_ value: MetalJSONValue3423?) -> String? {
  guard let string = metalString3423(value), string.count == 64,
        string.allSatisfy({ ("0"..."9").contains($0) || ("a"..."f").contains($0) }) else { return nil }
  return string
}

private func metalPercentile3423(_ values: [Double], _ p: Double) -> Double? {
  let sorted = values.filter { $0.isFinite && $0 >= 0 }.sorted()
  guard !sorted.isEmpty else { return nil }
  if sorted.count == 1 { return sorted[0] }
  let clamped = max(0, min(100, p))
  let rank = (clamped / 100) * Double(sorted.count - 1)
  let low = Int(rank.rounded(.down))
  let high = Int(rank.rounded(.up))
  let weight = rank - Double(low)
  return sorted[low] + (sorted[high] - sorted[low]) * weight
}

private let fm70SingleAgentWeightsCapGB = 25.0
private let fm70SerializedCouncilWeightsCapGB = 59.0
private let fm70TotalWiredCapGB = 70.2

// MARK: - Speculative parity receipt

struct PathReceipt3423: Equatable, Sendable {
  let coldReset: Bool
  let chunks: [Int]
  let outputSha256: String
}

struct ParityCase3423: Equatable, Sendable {
  let id: String
  let phase: String
  let promptTokens: Int
  let lcp: Int
  let stock: PathReceipt3423
  let ar: PathReceipt3423
  let speculative: PathReceipt3423
}

struct ParityDiagnostics3423: Equatable, Sendable {
  let stockVsArCompared: Int
  let stockVsArMismatches: [String]
  let arVsSpeculativeCompared: Int
  let arVsSpeculativeMismatches: [String]
  let invalidGeometry: [String]
  let sharedFastPath: [String]
  let arP50Ms: [String: Double]
}

struct ParityResult3423: Equatable, Sendable {
  let ok: Bool
  let code: String?
  let diagnostics: ParityDiagnostics3423?
}

private func parsePathReceipt3423(_ value: MetalJSONValue3423?) -> PathReceipt3423? {
  guard let record = metalStrict3423(value, ["rope", "prefill", "outputSha256"]),
        metalString3423(record["rope"]) == "mx.fast.rope",
        let outputSha256 = metalSha2563423(record["outputSha256"]),
        let prefill = metalStrict3423(record["prefill"], ["coldReset", "chunks"]),
        let coldReset = metalBool3423(prefill["coldReset"]),
        let chunkValues = metalArray3423(prefill["chunks"]), chunkValues.count <= 262_144 else { return nil }
  var chunks: [Int] = []
  for chunk in chunkValues {
    guard let count = metalCount3423(chunk, 1) else { return nil }
    chunks.append(count)
  }
  return PathReceipt3423(coldReset: coldReset, chunks: chunks, outputSha256: outputSha256)
}

private func parseParityCase3423(_ value: MetalJSONValue3423?) -> ParityCase3423? {
  guard let record = metalStrict3423(value, ["id", "phase", "promptTokens", "lcp", "stock", "ar", "speculative"]),
        let id = metalCaseId3423(record["id"]),
        let phase = metalString3423(record["phase"]), phase == "cold" || phase == "warm",
        let promptTokens = metalCount3423(record["promptTokens"], 1),
        let lcp = metalCount3423(record["lcp"]),
        let stock = parsePathReceipt3423(record["stock"]),
        let ar = parsePathReceipt3423(record["ar"]),
        let speculative = parsePathReceipt3423(record["speculative"]) else { return nil }
  return ParityCase3423(id: id, phase: phase, promptTokens: promptTokens, lcp: lcp,
                        stock: stock, ar: ar, speculative: speculative)
}

func evaluateSpeculativeParityReceipt3423(_ input: MetalJSONValue3423) -> ParityResult3423 {
  guard let record = metalStrict3423(input, ["cases", "precision", "recursion"]),
        let caseValues = metalArray3423(record["cases"]), (2...100_000).contains(caseValues.count),
        let precision = metalStrict3423(record["precision"], ["fp32Modules", "kvDtype", "arP50Ms"]),
        let modules = metalArray3423(precision["fp32Modules"]), modules.count == 2,
        let kvDtype = metalString3423(precision["kvDtype"]), kvDtype == "bf16" || kvDtype == "fp16",
        let arP50 = metalStrict3423(precision["arP50Ms"], ["nativeBf16", "nativeFp16", "boundaryFp32"]),
        let nativeBf16 = metalPositiveMs3423(arP50["nativeBf16"]),
        let nativeFp16 = metalPositiveMs3423(arP50["nativeFp16"]),
        let boundaryFp32 = metalPositiveMs3423(arP50["boundaryFp32"]),
        let recursion = metalStrict3423(record["recursion"],
                                        ["return_both", "state", "taps", "perTapRmsNorm", "projection", "hiddenCosineWeight"]),
        metalBool3423(recursion["return_both"]) == true,
        metalString3423(recursion["state"]) == "pre_norm",
        metalString3423(recursion["taps"]) == "pre_final_norm",
        metalBool3423(recursion["perTapRmsNorm"]) == true,
        metalString3423(recursion["projection"]) == "3H->H",
        metalNumber3423(recursion["hiddenCosineWeight"]) == 0 else {
    return ParityResult3423(ok: false, code: "invalid_parity_receipt", diagnostics: nil)
  }
  var fp32Modules: [String] = []
  for module in modules {
    guard let name = metalString3423(module), name == "model.norm" || name == "lm_head" else {
      return ParityResult3423(ok: false, code: "invalid_parity_receipt", diagnostics: nil)
    }
    fp32Modules.append(name)
  }
  var cases: [ParityCase3423] = []
  for value in caseValues {
    guard let parsed = parseParityCase3423(value) else {
      return ParityResult3423(ok: false, code: "invalid_parity_receipt", diagnostics: nil)
    }
    cases.append(parsed)
  }
  var seen = Set<String>()
  var phases = Set<String>()
  var stockVsAr: [String] = []
  var arVsSpeculative: [String] = []
  var sharedFastPath: [String] = []
  var invalidGeometry: [String] = []
  for row in cases {
    if seen.contains(row.id) {
      return ParityResult3423(ok: false, code: "duplicate_parity_case", diagnostics: nil)
    }
    seen.insert(row.id)
    phases.insert(row.phase)
    let mustReset = row.phase == "cold" || (row.promptTokens >= 32 && row.lcp < 16)
    let expectedTokens = row.promptTokens - (row.stock.coldReset ? 0 : row.lcp)
    let matches = [row.stock, row.ar, row.speculative].allSatisfy {
      $0.coldReset == row.stock.coldReset && $0.chunks == row.stock.chunks
    }
    if row.lcp > row.promptTokens || (row.phase == "cold" && row.lcp != 0)
      || (mustReset && !row.stock.coldReset) || !matches
      || row.stock.chunks.reduce(0, +) != expectedTokens {
      invalidGeometry.append(row.id)
    }
    if row.stock.outputSha256 != row.ar.outputSha256 {
      stockVsAr.append(row.id)
      if row.ar.outputSha256 == row.speculative.outputSha256 { sharedFastPath.append(row.id) }
    }
    if row.ar.outputSha256 != row.speculative.outputSha256 { arVsSpeculative.append(row.id) }
  }
  let diagnostics = ParityDiagnostics3423(
    stockVsArCompared: cases.count, stockVsArMismatches: stockVsAr,
    arVsSpeculativeCompared: cases.count, arVsSpeculativeMismatches: arVsSpeculative,
    invalidGeometry: invalidGeometry, sharedFastPath: sharedFastPath,
    arP50Ms: ["nativeBf16": nativeBf16, "nativeFp16": nativeFp16, "boundaryFp32": boundaryFp32])
  if phases.count != 2 || Set(fp32Modules).count != 2 || !invalidGeometry.isEmpty {
    return ParityResult3423(ok: false, code: "incomplete_or_misaligned_parity", diagnostics: diagnostics)
  }
  if !sharedFastPath.isEmpty {
    return ParityResult3423(ok: false, code: "FM-SHARED-FAST-PATH-BUG", diagnostics: diagnostics)
  }
  if !stockVsAr.isEmpty || !arVsSpeculative.isEmpty {
    return ParityResult3423(ok: false, code: "bitwise_parity_mismatch", diagnostics: diagnostics)
  }
  return ParityResult3423(ok: true, code: nil, diagnostics: diagnostics)
}

// MARK: - Integer-round floor telemetry

struct Timing3423: Equatable, Sendable {
  let prefillMs: Double
  let decodeMs: Double
  let outputTokens: Int
}

struct TimingSummary3423: Equatable, Sendable {
  let prefillMs: Double
  let decodeMs: Double
  let decodeMsPerToken: Double
  let p50Ms: Double
  let p95Ms: Double
}

struct TelemetryResult3423: Equatable, Sendable {
  let ok: Bool
  let code: String?
  let hardwareFloorMs: Double?
  let p50BudgetMs: Double?
  let floorAllowsTarget: Bool?
  let measuredP50MeetsTarget: Bool?
  let ar: TimingSummary3423?
  let speculative: TimingSummary3423?
  let eagleOff: TimingSummary3423?
  let outputTokens: Int?
  let p50Speedup: Double?
  let p95Speedup: Double?
  let tokSpeedup: Double?
  let promptMeanTau: Double?
  let globalTau: Double?
}

private func parseTiming3423(_ value: MetalJSONValue3423?) -> Timing3423? {
  guard let record = metalStrict3423(value, ["prefillMs", "decodeMs", "outputTokens"]),
        let prefillMs = metalPositiveMs3423(record["prefillMs"]),
        let decodeMs = metalDuration3423(record["decodeMs"]),
        let outputTokens = metalCount3423(record["outputTokens"]) else { return nil }
  return Timing3423(prefillMs: prefillMs, decodeMs: decodeMs, outputTokens: outputTokens)
}

private func summarizeTiming3423(_ samples: [Timing3423], _ outputTokens: Int) -> TimingSummary3423 {
  let prefillMs = samples.reduce(0.0) { $0 + $1.prefillMs }
  let decodeMs = samples.reduce(0.0) { $0 + $1.decodeMs }
  let totals = samples.map { $0.prefillMs + $0.decodeMs }
  return TimingSummary3423(
    prefillMs: prefillMs, decodeMs: decodeMs,
    decodeMsPerToken: decodeMs / Double(outputTokens),
    p50Ms: metalPercentile3423(totals, 50) ?? 0,
    p95Ms: metalPercentile3423(totals, 95) ?? 0)
}

func metalKvCopyCacheKey3423(_ capacity: Int, _ destinationOffset: Int) -> String? {
  guard destinationOffset >= 0, destinationOffset < capacity else { return nil }
  return "\(capacity):\(destinationOffset)"
}

func computeIntegerRoundFloorAndTelemetry3423(_ input: MetalJSONValue3423) -> TelemetryResult3423 {
  let invalid = TelemetryResult3423(ok: false, code: "invalid_telemetry_or_qmv_geometry",
                                    hardwareFloorMs: nil, p50BudgetMs: nil, floorAllowsTarget: nil,
                                    measuredP50MeetsTarget: nil, ar: nil, speculative: nil, eagleOff: nil,
                                    outputTokens: nil, p50Speedup: nil, p95Speedup: nil, tokSpeedup: nil,
                                    promptMeanTau: nil, globalTau: nil)
  guard let record = metalStrict3423(input, ["targetP50Speedup", "floor", "qmv", "cases"]),
        let targetP50Speedup = metalPositiveMs3423(record["targetP50Speedup"]),
        let floor = metalStrict3423(record["floor"], ["prefillMs", "verifyMs", "rounds"]),
        let floorPrefillMs = metalPositiveMs3423(floor["prefillMs"]),
        let floorVerifyMs = metalPositiveMs3423(floor["verifyMs"]),
        let floorRounds = metalCount3423(floor["rounds"]),
        let qmv = metalStrict3423(record["qmv"],
                                  ["verifyWidth", "kvCopyCacheKey", "callerKvAliases", "mtpLayers",
                                   "mtpKvBuckets", "hostReadbacksPerVerify"]),
        let verifyWidth = metalCount3423(qmv["verifyWidth"], 1, 5),
        let cacheKey = metalArray3423(qmv["kvCopyCacheKey"]), cacheKey.count == 2,
        metalString3423(cacheKey[0]) == "cap", metalString3423(cacheKey[1]) == "dst_off",
        metalCount3423(qmv["callerKvAliases"]) == 0,
        metalCount3423(qmv["mtpLayers"]) == 1,
        let buckets = metalArray3423(qmv["mtpKvBuckets"]), buckets.count == 2,
        metalCount3423(buckets[0]) == 2048, metalCount3423(buckets[1]) == 4096,
        metalCount3423(qmv["hostReadbacksPerVerify"]) == 1,
        let caseValues = metalArray3423(record["cases"]), (1...100_000).contains(caseValues.count) else {
    return invalid
  }
  struct BenchmarkCase3423 {
    let id: String
    let ar: Timing3423
    let speculative: Timing3423
    let eagleOff: Timing3423
    let rounds: Int
    let tokensCommittedInRounds: Int
  }
  var cases: [BenchmarkCase3423] = []
  for value in caseValues {
    guard let row = metalStrict3423(value, ["id", "ar", "speculative", "eagleOff", "rounds", "tokensCommittedInRounds"]),
          let id = metalCaseId3423(row["id"]),
          let ar = parseTiming3423(row["ar"]),
          let speculative = parseTiming3423(row["speculative"]),
          let eagleOff = parseTiming3423(row["eagleOff"]),
          let rounds = metalCount3423(row["rounds"]),
          let tokensCommittedInRounds = metalCount3423(row["tokensCommittedInRounds"]) else { return invalid }
    cases.append(BenchmarkCase3423(id: id, ar: ar, speculative: speculative, eagleOff: eagleOff,
                                   rounds: rounds, tokensCommittedInRounds: tokensCommittedInRounds))
  }
  var seen = Set<String>()
  var rounds = 0
  var roundTokens = 0
  var promptTau = 0.0
  var outputTokens = 0
  for sample in cases {
    let unmatched = seen.contains(sample.id)
      || sample.speculative.outputTokens != sample.ar.outputTokens
      || sample.eagleOff.outputTokens != sample.ar.outputTokens
      || [sample.ar, sample.speculative, sample.eagleOff].contains(where: { $0.outputTokens > 0 && $0.decodeMs == 0 })
      || sample.tokensCommittedInRounds > sample.ar.outputTokens
      || sample.tokensCommittedInRounds < sample.rounds
      || (sample.rounds == 0 && sample.tokensCommittedInRounds != 0)
      || sample.tokensCommittedInRounds > sample.rounds * verifyWidth
    if unmatched {
      return TelemetryResult3423(ok: false, code: "unmatched_fixed_work", hardwareFloorMs: nil,
                                 p50BudgetMs: nil, floorAllowsTarget: nil, measuredP50MeetsTarget: nil,
                                 ar: nil, speculative: nil, eagleOff: nil, outputTokens: nil,
                                 p50Speedup: nil, p95Speedup: nil, tokSpeedup: nil,
                                 promptMeanTau: nil, globalTau: nil)
    }
    seen.insert(sample.id)
    outputTokens += sample.ar.outputTokens
    rounds += sample.rounds
    roundTokens += sample.tokensCommittedInRounds
    promptTau += sample.rounds == 0 ? 1 : Double(sample.tokensCommittedInRounds) / Double(sample.rounds)
  }
  if outputTokens == 0 {
    return TelemetryResult3423(ok: false, code: "empty_fixed_work", hardwareFloorMs: nil, p50BudgetMs: nil,
                               floorAllowsTarget: nil, measuredP50MeetsTarget: nil, ar: nil, speculative: nil,
                               eagleOff: nil, outputTokens: nil, p50Speedup: nil, p95Speedup: nil,
                               tokSpeedup: nil, promptMeanTau: nil, globalTau: nil)
  }
  let ar = summarizeTiming3423(cases.map(\.ar), outputTokens)
  let speculative = summarizeTiming3423(cases.map(\.speculative), outputTokens)
  let eagleOff = summarizeTiming3423(cases.map(\.eagleOff), outputTokens)
  let hardwareFloorMs = floorPrefillMs + Double(floorRounds) * floorVerifyMs
  let p50BudgetMs = ar.p50Ms / targetP50Speedup
  let p50Speedup = ar.p50Ms / speculative.p50Ms
  let p95Speedup = ar.p95Ms / speculative.p95Ms
  let tokSpeedup = ar.decodeMs / speculative.decodeMs
  guard [p50BudgetMs, p50Speedup, p95Speedup, tokSpeedup].allSatisfy(\.isFinite) else {
    return TelemetryResult3423(ok: false, code: "invalid_telemetry_ratio", hardwareFloorMs: nil,
                               p50BudgetMs: nil, floorAllowsTarget: nil, measuredP50MeetsTarget: nil,
                               ar: nil, speculative: nil, eagleOff: nil, outputTokens: nil,
                               p50Speedup: nil, p95Speedup: nil, tokSpeedup: nil,
                               promptMeanTau: nil, globalTau: nil)
  }
  return TelemetryResult3423(
    ok: true, code: nil, hardwareFloorMs: hardwareFloorMs, p50BudgetMs: p50BudgetMs,
    floorAllowsTarget: hardwareFloorMs <= p50BudgetMs,
    measuredP50MeetsTarget: p50Speedup >= targetP50Speedup,
    ar: ar, speculative: speculative, eagleOff: eagleOff, outputTokens: outputTokens,
    p50Speedup: p50Speedup, p95Speedup: p95Speedup, tokSpeedup: tokSpeedup,
    promptMeanTau: promptTau / Double(cases.count),
    globalTau: rounds == 0 ? nil : Double(roundTokens) / Double(rounds))
}

// MARK: - Lazy layerwise load

enum LoadStep3423: Equatable, Sendable {
  case materializeShared
  case materializeVisionTower
  case materializeLayer(Int)
  case sync
}

struct LoadPlan3423: Equatable, Sendable {
  let ok: Bool
  let code: String?
  let lazy: Bool
  let steps: [LoadStep3423]
}

func planLazyLayerwiseMetalLoad3423(_ input: MetalJSONValue3423) -> LoadPlan3423 {
  guard let record = metalStrict3423(input, ["transformerLayers", "hasVisionTower", "textOnly"]),
        let transformerLayers = metalCount3423(record["transformerLayers"], 1, 10_000),
        let hasVisionTower = metalBool3423(record["hasVisionTower"]),
        let textOnly = metalBool3423(record["textOnly"]) else {
    return LoadPlan3423(ok: false, code: "invalid_layerwise_load_input", lazy: false, steps: [])
  }
  if !textOnly && !hasVisionTower {
    return LoadPlan3423(ok: false, code: "vision_tower_missing", lazy: false, steps: [])
  }
  var steps: [LoadStep3423] = [.materializeShared]
  for layerIndex in 0..<transformerLayers {
    steps.append(.materializeLayer(layerIndex))
    if (layerIndex + 1) % 8 == 0 { steps.append(.sync) }
  }
  let useVision = hasVisionTower && !textOnly
  if useVision { steps.append(.materializeVisionTower) }
  if transformerLayers % 8 != 0 || useVision { steps.append(.sync) }
  return LoadPlan3423(ok: true, code: nil, lazy: true, steps: steps)
}

// MARK: - Cross-bitwidth SpecDec curve

struct CurvePoint3423: Equatable, Sendable {
  let bits: String
  let verifyTokensPerSecond: Double
  let solvesPerHour: Double
  let speedup: Double
  let codingCollapsed: Bool
}

struct CurveResult3423: Equatable, Sendable {
  let ok: Bool
  let code: String?
  let verifyWidth: Int?
  let curve: [CurvePoint3423]?
  let qmm6BitCliff: Bool?
  let blockedBits: [String]?
}

func auditCrossBitwidthSpecDecCurve3423(_ input: MetalJSONValue3423) -> CurveResult3423 {
  let invalid = CurveResult3423(ok: false, code: "invalid_precision_curve", verifyWidth: nil,
                                curve: nil, qmm6BitCliff: nil, blockedBits: nil)
  guard let record = metalStrict3423(input, ["cases", "outputTokens", "verifyWidth", "points"]),
        let cases = metalCount3423(record["cases"], 1),
        let outputTokens = metalCount3423(record["outputTokens"], 1),
        let verifyWidth = metalCount3423(record["verifyWidth"], 2),
        let pointValues = metalArray3423(record["points"]), pointValues.count == 6 else { return invalid }
  struct Point3423 {
    let bits: String
    let arDecodeMs: Double
    let speculativeDecodeMs: Double
    let wallMs: Double
    let solved: Int
  }
  var points: [Point3423] = []
  for value in pointValues {
    guard let row = metalStrict3423(value, ["bits", "arDecodeMs", "speculativeDecodeMs", "wallMs", "solved"]),
          let bits = metalString3423(row["bits"]),
          ["2", "2-mixed", "4", "6", "8", "16"].contains(bits),
          let arDecodeMs = metalPositiveMs3423(row["arDecodeMs"]),
          let speculativeDecodeMs = metalPositiveMs3423(row["speculativeDecodeMs"]),
          let wallMs = metalPositiveMs3423(row["wallMs"]),
          let solved = metalCount3423(row["solved"]) else { return invalid }
    points.append(Point3423(bits: bits, arDecodeMs: arDecodeMs, speculativeDecodeMs: speculativeDecodeMs,
                            wallMs: wallMs, solved: solved))
  }
  let curve = points.map { point in
    CurvePoint3423(
      bits: point.bits,
      verifyTokensPerSecond: Double(outputTokens) / (point.speculativeDecodeMs / 1_000),
      solvesPerHour: Double(point.solved) / (point.wallMs / 3_600_000),
      speedup: point.arDecodeMs / point.speculativeDecodeMs,
      codingCollapsed: (point.bits == "2" || point.bits == "2-mixed") && point.solved == 0)
  }
  if Set(points.map(\.bits)).count != points.count
    || points.contains(where: { $0.solved > cases || $0.wallMs < $0.speculativeDecodeMs })
    || curve.contains(where: { ![$0.verifyTokensPerSecond, $0.solvesPerHour, $0.speedup].allSatisfy(\.isFinite) }) {
    return CurveResult3423(ok: false, code: "invalid_matched_precision_curve", verifyWidth: nil,
                           curve: nil, qmm6BitCliff: nil, blockedBits: nil)
  }
  let six = curve.first(where: { $0.bits == "6" })
  let qmm6BitCliff = six != nil && curve.filter { $0.bits == "4" || $0.bits == "8" }
    .allSatisfy { six!.verifyTokensPerSecond < $0.verifyTokensPerSecond }
  let blockedBits = curve.filter(\.codingCollapsed).map(\.bits)
  return CurveResult3423(
    ok: blockedBits.isEmpty, code: blockedBits.isEmpty ? nil : "two_bit_coding_collapse",
    verifyWidth: verifyWidth, curve: curve, qmm6BitCliff: qmm6BitCliff, blockedBits: blockedBits)
}

// MARK: - Metal turn token

let metalTurnTokenBytes3423 = 64

func validateMetalTurnTokenRecord3423(_ bytes: [UInt8], _ expectedOwnerPid: Int, _ expectedGeneration: Int) -> Bool {
  guard bytes.count == metalTurnTokenBytes3423,
        (1...0x7fffffff).contains(expectedOwnerPid), expectedGeneration > 0 else { return false }
  func uint32LE(_ offset: Int) -> UInt32 {
    UInt32(bytes[offset]) | (UInt32(bytes[offset + 1]) << 8)
      | (UInt32(bytes[offset + 2]) << 16) | (UInt32(bytes[offset + 3]) << 24)
  }
  func uint64LE(_ offset: Int) -> UInt64 {
    var value: UInt64 = 0
    for index in 0..<8 { value |= UInt64(bytes[offset + index]) << (8 * index) }
    return value
  }
  return uint32LE(0) == 1 && uint32LE(4) == UInt32(expectedOwnerPid)
    && uint64LE(8) == UInt64(expectedGeneration)
    && bytes[16...].allSatisfy { $0 == 0 }
}

// MARK: - Two-process co-residency hygiene

struct HygieneResult3423: Equatable, Sendable {
  let ok: Bool
  let errors: [String]
  let forcedThinking: Bool
  let wiredBytes: Double
}

private func metalStartsWithThink3423(_ text: String) -> Bool {
  guard let regex = try? NSRegularExpression(
    pattern: #"^\s*(?:(?:<\|assistant\|>|<\|im_start\|>assistant)\s*)?(?:<think>|</think>|<\|think\|>|<\|\/think\|>)"#,
    options: []) else { return false }
  return regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
}

private func parseByteArray3423(_ value: MetalJSONValue3423?) -> [UInt8]? {
  guard let items = metalArray3423(value) else { return nil }
  var bytes: [UInt8] = []
  for item in items {
    guard let number = metalNumber3423(item), number.isFinite, number == number.rounded(),
          (0...255).contains(number) else { return nil }
    bytes.append(UInt8(number))
  }
  return bytes
}

func validateTwoProcessCoresidencyAndServingHygiene3423(_ input: MetalJSONValue3423) -> HygieneResult3423 {
  let invalid = HygieneResult3423(ok: false, errors: ["invalid_serving_receipt"], forcedThinking: false, wiredBytes: 0)
  guard let record = metalStrict3423(input,
                                     ["processes", "swapBeforeBytes", "swapAfterBytes", "prefillChunk",
                                      "diskCacheGiB", "mode", "hostWiredCeilingBytes", "weightsBytes",
                                      "kvBytes", "scratchBytes", "reflexP99Ms", "canary", "turnToken"]),
        let processValues = metalArray3423(record["processes"]), processValues.count == 2,
        let swapBeforeBytes = metalCount3423(record["swapBeforeBytes"]),
        let swapAfterBytes = metalCount3423(record["swapAfterBytes"]),
        let prefillChunk = metalCount3423(record["prefillChunk"], 1),
        let diskCacheGiB = metalDuration3423(record["diskCacheGiB"]),
        let mode = metalString3423(record["mode"]), mode == "single-agent" || mode == "serialized-council",
        let hostWiredCeilingBytes = metalCount3423(record["hostWiredCeilingBytes"], 1),
        let weightsBytes = metalCount3423(record["weightsBytes"], 1),
        let kvBytes = metalCount3423(record["kvBytes"]),
        let scratchBytes = metalCount3423(record["scratchBytes"]),
        let reflexP99Ms = metalPositiveMs3423(record["reflexP99Ms"]),
        let canary = metalStrict3423(record["canary"],
                                     ["enableThinking", "rawOutput", "assistantPrefill", "generatedTokens",
                                      "thinkingTokens", "rlMultiTurnAgent", "evaluation"]),
        metalBool3423(canary["enableThinking"]) == false,
        let rawOutput = metalString3423(canary["rawOutput"]), rawOutput.count <= 1_048_576,
        let assistantPrefill = metalString3423(canary["assistantPrefill"]), assistantPrefill.count <= 4096,
        let generatedTokens = metalCount3423(canary["generatedTokens"], 1),
        let thinkingTokens = metalCount3423(canary["thinkingTokens"]),
        let rlMultiTurnAgent = metalBool3423(canary["rlMultiTurnAgent"]),
        let evaluation = metalString3423(canary["evaluation"]),
        evaluation == "single-shot-no-think" || evaluation == "native-multi-turn",
        let turnToken = metalStrict3423(record["turnToken"], ["bytes", "ownerPid", "generation"]),
        let tokenBytes = parseByteArray3423(turnToken["bytes"]),
        let tokenOwnerPid = metalCount3423(turnToken["ownerPid"], 1, 0x7fffffff),
        let tokenGeneration = metalCount3423(turnToken["generation"], 1) else { return invalid }
  struct Process3423 {
    let role: String
    let pid: Int
    let startMs: Double
    let endMs: Double
    let specDecActive: Bool
  }
  var processes: [Process3423] = []
  for value in processValues {
    guard let row = metalStrict3423(value, ["role", "pid", "startMs", "endMs", "specDecActive"]),
          let role = metalString3423(row["role"]), role == "reflex" || role == "agent",
          let pid = metalCount3423(row["pid"], 1, 0x7fffffff),
          let startMs = metalDuration3423(row["startMs"]),
          let endMs = metalPositiveMs3423(row["endMs"]),
          let specDecActive = metalBool3423(row["specDecActive"]) else { return invalid }
    processes.append(Process3423(role: role, pid: pid, startMs: startMs, endMs: endMs, specDecActive: specDecActive))
  }
  let first = processes[0]
  let second = processes[1]
  var errors: [String] = []
  if first.pid == second.pid || first.role == second.role || !first.specDecActive || !second.specDecActive
    || max(first.startMs, second.startMs) >= min(first.endMs, second.endMs) {
    errors.append("independent_overlapping_specdec_processes_required")
  }
  if swapAfterBytes != swapBeforeBytes { errors.append("swap_delta_must_be_zero") }
  if prefillChunk > 256 { errors.append("prefill_chunk_exceeds_256") }
  if diskCacheGiB != 0 { errors.append("disk_cache_must_be_disabled") }
  let weightsCapGb = mode == "single-agent" ? fm70SingleAgentWeightsCapGB : fm70SerializedCouncilWeightsCapGB
  let wiredBytes = Double(weightsBytes) + Double(kvBytes) + Double(scratchBytes)
  if Double(weightsBytes) > weightsCapGb * 1e9 { errors.append("resident_weights_cap") }
  if wiredBytes > min(fm70TotalWiredCapGB * 1e9, Double(hostWiredCeilingBytes)) { errors.append("total_wired_cap") }
  if reflexP99Ms > 70 { errors.append("reflex_p99_exceeds_70_ms") }
  let forcedThinking = metalStartsWithThink3423(rawOutput) || metalStartsWithThink3423(assistantPrefill)
    || thinkingTokens > 0
  if rawOutput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || thinkingTokens > generatedTokens {
    errors.append("invalid_canary")
  }
  if forcedThinking { errors.append("forced_thinking_with_flag_disabled") }
  if rlMultiTurnAgent && evaluation != "native-multi-turn" {
    errors.append("native_multi_turn_evaluation_required")
  }
  if !(tokenOwnerPid == first.pid || tokenOwnerPid == second.pid)
    || !validateMetalTurnTokenRecord3423(tokenBytes, tokenOwnerPid, tokenGeneration) {
    errors.append("invalid_metal_turn_token")
  }
  return HygieneResult3423(ok: errors.isEmpty, errors: errors, forcedThinking: forcedThinking, wiredBytes: wiredBytes)
}
