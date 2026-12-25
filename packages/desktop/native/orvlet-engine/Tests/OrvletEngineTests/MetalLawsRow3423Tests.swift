// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for the
// speculative-parity receipt, integer-round floor telemetry, lazy
// layerwise load planner, cross-bitwidth SpecDec curve audit, Metal
// turn-token ABI and two-process co-residency hygiene checks, mirroring
// `packages/shared/test/council-r2-seat1-wave-a1.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct MetalLawsRow3423Tests {
  private func num(_ value: Double) -> MetalJSONValue3423 { .number(value) }
  private func str(_ value: String) -> MetalJSONValue3423 { .string(value) }
  private func bool(_ value: Bool) -> MetalJSONValue3423 { .bool(value) }
  private func arr(_ values: [MetalJSONValue3423]) -> MetalJSONValue3423 { .array(values) }
  private func obj(_ pairs: [(String, MetalJSONValue3423)]) -> MetalJSONValue3423 {
    .object(Dictionary(uniqueKeysWithValues: pairs))
  }

  private func pathReceipt(_ hash: String, coldReset: Bool = true, chunks: [Int] = [32]) -> MetalJSONValue3423 {
    obj([("rope", str("mx.fast.rope")),
         ("prefill", obj([("coldReset", bool(coldReset)), ("chunks", arr(chunks.map { num(Double($0)) })) ])),
         ("outputSha256", str(hash))])
  }

  private func parityReceipt() -> MetalJSONValue3423 {
    let checkpoint = String(repeating: "a", count: 64)
    let row = obj([("promptTokens", num(32)), ("lcp", num(0)),
                   ("stock", pathReceipt(checkpoint)), ("ar", pathReceipt(checkpoint)),
                   ("speculative", pathReceipt(checkpoint))])
    func withId(_ id: String, _ phase: String, _ lcp: Int) -> MetalJSONValue3423 {
      var record = Dictionary(uniqueKeysWithValues: [
        ("promptTokens", num(32)), ("lcp", num(Double(lcp))),
        ("stock", pathReceipt(checkpoint)), ("ar", pathReceipt(checkpoint)),
        ("speculative", pathReceipt(checkpoint)),
      ])
      record["id"] = str(id)
      record["phase"] = str(phase)
      return .object(record)
    }
    _ = row
    return obj([
      ("cases", arr([withId("cold", "cold", 0), withId("warm", "warm", 15)])),
      ("precision", obj([
        ("fp32Modules", arr([str("model.norm"), str("lm_head")])),
        ("kvDtype", str("bf16")),
        ("arP50Ms", obj([("nativeBf16", num(20)), ("nativeFp16", num(24)), ("boundaryFp32", num(32.02))])),
      ])),
      ("recursion", obj([
        ("return_both", bool(true)), ("state", str("pre_norm")), ("taps", str("pre_final_norm")),
        ("perTapRmsNorm", bool(true)), ("projection", str("3H->H")), ("hiddenCosineWeight", num(0)),
      ])),
    ])
  }

  @Test func parityCoversColdAndWarmIndependently() {
    let result = evaluateSpeculativeParityReceipt3423(parityReceipt())
    #expect(result.ok)
    #expect(result.diagnostics?.stockVsArMismatches == [])
    #expect(result.diagnostics?.arVsSpeculativeMismatches == [])
  }

  @Test func sharedFastPathMismatchIsVisible() {
    var receipt = parityReceipt()
    if case .object(var record) = receipt, case .array(var cases)? = record["cases"] {
      if case .object(var warm) = cases[1] {
        warm["stock"] = pathReceipt(String(repeating: "b", count: 64))
        cases[1] = .object(warm)
        record["cases"] = .array(cases)
        receipt = .object(record)
      }
    }
    let result = evaluateSpeculativeParityReceipt3423(receipt)
    #expect(result.ok == false)
    #expect(result.code == "FM-SHARED-FAST-PATH-BUG")
    #expect(result.diagnostics?.sharedFastPath == ["warm"])
    #expect(result.diagnostics?.arVsSpeculativeMismatches == [])
  }

  @Test func parityRejectsMalformedReceipts() {
    #expect(evaluateSpeculativeParityReceipt3423(.null).ok == false)
    #expect(evaluateSpeculativeParityReceipt3423(.object([:])).ok == false)
    var receipt = parityReceipt()
    if case .object(var record) = receipt {
      record["precision"] = obj([
        ("fp32Modules", arr([str("model.norm"), str("lm_head")])),
        ("kvDtype", str("fp32")),
        ("arP50Ms", obj([("nativeBf16", num(20)), ("nativeFp16", num(24)), ("boundaryFp32", num(32.02))])),
      ])
      receipt = .object(record)
    }
    #expect(evaluateSpeculativeParityReceipt3423(receipt).ok == false)
  }

  private func timings(_ id: String, _ arMs: Double, _ specMs: Double, _ tokens: Int,
                       _ rounds: Int, _ roundTokens: Int) -> MetalJSONValue3423 {
    func timing(_ decodeMs: Double, _ tokens: Int, _ prefillMs: Double) -> MetalJSONValue3423 {
      obj([("prefillMs", num(prefillMs)), ("decodeMs", num(decodeMs)), ("outputTokens", num(Double(tokens)))])
    }
    return obj([
      ("id", str(id)), ("rounds", num(Double(rounds))), ("tokensCommittedInRounds", num(Double(roundTokens))),
      ("ar", timing(arMs, tokens, 8)), ("speculative", timing(specMs, tokens, 10)),
      ("eagleOff", timing(arMs - 1, tokens, 8)),
    ])
  }

  private func telemetry() -> MetalJSONValue3423 {
    obj([
      ("qmv", obj([
        ("verifyWidth", num(5)), ("kvCopyCacheKey", arr([str("cap"), str("dst_off")])),
        ("callerKvAliases", num(0)), ("mtpLayers", num(1)),
        ("mtpKvBuckets", arr([num(2048), num(4096)])), ("hostReadbacksPerVerify", num(1)),
      ])),
      ("targetP50Speedup", num(1.25)),
      ("floor", obj([("prefillMs", num(7.62)), ("verifyMs", num(6)), ("rounds", num(3))])),
      ("cases", arr([
        timings("one", 20, 12, 2, 1, 2), timings("two", 24.02, 18, 9, 3, 9), timings("three", 32, 25, 1, 0, 0),
      ])),
    ])
  }

  @Test func threeVerifyRoundsMissTheP50Floor() {
    let result = computeIntegerRoundFloorAndTelemetry3423(telemetry())
    #expect(result.ok)
    #expect(result.hardwareFloorMs == 25.62)
    #expect(String(format: "%.3f", result.p50BudgetMs ?? -1) == "25.616")
    #expect(result.floorAllowsTarget == false)
    #expect(result.measuredP50MeetsTarget == false)
    #expect(result.ar?.prefillMs == 24)
    #expect(result.speculative?.decodeMs == 55)
    #expect(result.eagleOff?.decodeMs == (result.ar?.decodeMs ?? -1) - 3)
    #expect(result.promptMeanTau == 2)
    #expect(result.globalTau == 2.75)
    #expect(result.tokSpeedup == (result.ar?.decodeMs ?? -1) / (result.speculative?.decodeMs ?? -1))
    #expect((result.tokSpeedup ?? 0) > 1.25)
    #expect(String(format: "%.4f", result.p95Speedup ?? -1) == String(format: "%.4f", 39.202 / 34.3))
    var two = telemetry()
    if case .object(var record) = two {
      record["floor"] = obj([("prefillMs", num(7.62)), ("verifyMs", num(6)), ("rounds", num(2))])
      two = .object(record)
    }
    #expect(computeIntegerRoundFloorAndTelemetry3423(two).floorAllowsTarget == true)
  }

  @Test func telemetryRejectsQmvCliffsAndUnmatchedWork() {
    #expect([metalKvCopyCacheKey3423(2048, 4), metalKvCopyCacheKey3423(2048, 5),
             metalKvCopyCacheKey3423(4096, 4), metalKvCopyCacheKey3423(2048, 2048)]
            == ["2048:4", "2048:5", "4096:4", nil])
    var badWidth = telemetry()
    if case .object(var record) = badWidth {
      record["qmv"] = obj([
        ("verifyWidth", num(6)), ("kvCopyCacheKey", arr([str("cap"), str("dst_off")])),
        ("callerKvAliases", num(0)), ("mtpLayers", num(1)),
        ("mtpKvBuckets", arr([num(2048), num(4096)])), ("hostReadbacksPerVerify", num(1)),
      ])
      badWidth = .object(record)
    }
    #expect(computeIntegerRoundFloorAndTelemetry3423(badWidth).ok == false)
    var unmatched = telemetry()
    if case .object(var record) = unmatched {
      record["cases"] = arr([timings("one", 3, 2, 1, 0, 1)])
      unmatched = .object(record)
    }
    #expect(computeIntegerRoundFloorAndTelemetry3423(unmatched).ok == false)
    var zeroRounds = telemetry()
    if case .object(var record) = zeroRounds {
      record["cases"] = arr([timings("one", 3, 2, 1, 0, 0)])
      zeroRounds = .object(record)
    }
    let zeroResult = computeIntegerRoundFloorAndTelemetry3423(zeroRounds)
    #expect(zeroResult.ok && zeroResult.globalTau == nil)
  }

  @Test func lazyMaterializationSyncsEveryEightLayers() {
    let plan = planLazyLayerwiseMetalLoad3423(obj([
      ("transformerLayers", num(17)), ("hasVisionTower", bool(true)), ("textOnly", bool(true)),
    ]))
    #expect(plan.ok && plan.lazy)
    #expect(plan.steps.enumerated().compactMap { $0.element == .sync ? $0.offset : nil } == [9, 18, 20])
    #expect(plan.steps.compactMap { if case .materializeLayer(let index) = $0 { return index }; return nil }
            == Array(0..<17))
    let multimodal = planLazyLayerwiseMetalLoad3423(obj([
      ("transformerLayers", num(8)), ("hasVisionTower", bool(true)), ("textOnly", bool(false)),
    ]))
    #expect(Array(multimodal.steps.suffix(2)) == [.materializeVisionTower, .sync])
    #expect(planLazyLayerwiseMetalLoad3423(obj([
      ("transformerLayers", num(8)), ("hasVisionTower", bool(false)), ("textOnly", bool(false)),
    ])).ok == false)
    #expect(planLazyLayerwiseMetalLoad3423(obj([
      ("transformerLayers", num(0)), ("hasVisionTower", bool(false)), ("textOnly", bool(true)),
    ])).ok == false)
  }

  private func precisionCurve() -> MetalJSONValue3423 {
    let bits = ["2", "2-mixed", "4", "6", "8", "16"]
    let points = bits.enumerated().map { index, bit in
      obj([("bits", str(bit)), ("arDecodeMs", num(1000)),
           ("speculativeDecodeMs", num(bit == "6" ? 900 : 500)), ("wallMs", num(3600)),
           ("solved", num(Double(index < 2 ? 0 : 9)))])
    }
    return obj([("cases", num(24)), ("outputTokens", num(400)), ("verifyWidth", num(16)),
                ("points", arr(points))])
  }

  @Test func sixBitCliffAndTwoBitCollapseStayVisible() {
    let result = auditCrossBitwidthSpecDecCurve3423(precisionCurve())
    #expect(result.ok == false)
    #expect(result.blockedBits == ["2", "2-mixed"])
    #expect(result.qmm6BitCliff == true)
    #expect(result.curve?[2].solvesPerHour == 9000)
    var clean = precisionCurve()
    if case .object(var record) = clean, case .array(let points)? = record["points"] {
      let fixed: [MetalJSONValue3423] = points.map { value in
        if case .object(var row) = value {
          row["solved"] = num(1)
          row["speculativeDecodeMs"] = num(500)
          return MetalJSONValue3423.object(row)
        }
        return value
      }
      record["points"] = .array(fixed)
      clean = .object(record)
    }
    let cleanResult = auditCrossBitwidthSpecDecCurve3423(clean)
    #expect(cleanResult.ok && cleanResult.qmm6BitCliff == false)
    #expect(auditCrossBitwidthSpecDecCurve3423(obj([
      ("cases", num(24)), ("outputTokens", num(400)), ("verifyWidth", num(1)),
      ("points", arr(Array(repeating: obj([("bits", str("2")), ("arDecodeMs", num(1000)),
                                          ("speculativeDecodeMs", num(500)), ("wallMs", num(3600)),
                                          ("solved", num(0))]), count: 6))),
    ])).ok == false)
  }

  private func tokenBytes(_ ownerPid: Int = 22, _ generation: Int = 2) -> [UInt8] {
    var bytes = [UInt8](repeating: 0, count: 64)
    bytes[0] = 1
    bytes[4] = UInt8(ownerPid & 0xff)
    bytes[5] = UInt8((ownerPid >> 8) & 0xff)
    bytes[6] = UInt8((ownerPid >> 16) & 0xff)
    bytes[7] = UInt8((ownerPid >> 24) & 0xff)
    bytes[8] = UInt8(generation & 0xff)
    bytes[9] = UInt8((generation >> 8) & 0xff)
    return bytes
  }

  private func serving() -> MetalJSONValue3423 {
    func process(_ role: String, _ pid: Int, _ start: Double, _ end: Double) -> MetalJSONValue3423 {
      obj([("role", str(role)), ("pid", num(Double(pid))), ("startMs", num(start)),
           ("endMs", num(end)), ("specDecActive", bool(true))])
    }
    return obj([
      ("processes", arr([process("reflex", 11, 0, 50), process("agent", 22, 20, 100)])),
      ("swapBeforeBytes", num(300)), ("swapAfterBytes", num(300)), ("prefillChunk", num(256)),
      ("diskCacheGiB", num(0)), ("mode", str("single-agent")),
      ("hostWiredCeilingBytes", num(96e9)), ("weightsBytes", num(25e9)), ("kvBytes", num(10e9)),
      ("scratchBytes", num(5e9)), ("reflexP99Ms", num(70)),
      ("canary", obj([("enableThinking", bool(false)), ("rawOutput", str("OK")),
                      ("assistantPrefill", str("")), ("generatedTokens", num(1)),
                      ("thinkingTokens", num(0)), ("rlMultiTurnAgent", bool(false)),
                      ("evaluation", str("single-shot-no-think"))])),
      ("turnToken", obj([("bytes", arr(tokenBytes().map { num(Double($0)) })),
                         ("ownerPid", num(22)), ("generation", num(2))])),
    ])
  }

  @Test func coResidencyAdmitsExactCapsAndDetectsViolations() {
    #expect(validateTwoProcessCoresidencyAndServingHygiene3423(serving()).ok)
    var council = serving()
    if case .object(var record) = council {
      record["mode"] = str("serialized-council")
      record["weightsBytes"] = num(59e9)
      record["kvBytes"] = num(10e9)
      record["scratchBytes"] = num(1.2e9)
      council = .object(record)
    }
    #expect(validateTwoProcessCoresidencyAndServingHygiene3423(council).ok)
    var swap = serving()
    if case .object(var record) = swap { record["swapAfterBytes"] = num(301); swap = .object(record) }
    #expect(validateTwoProcessCoresidencyAndServingHygiene3423(swap).ok == false)
    var overCap = serving()
    if case .object(var record) = overCap { record["weightsBytes"] = num(25e9 + 1); overCap = .object(record) }
    #expect(validateTwoProcessCoresidencyAndServingHygiene3423(overCap).ok == false)
    var forced = serving()
    if case .object(var record) = forced, case .object(var canary)? = record["canary"] {
      canary["rawOutput"] = str(" <|assistant|>\n<think>\n</think>\nOK")
      record["canary"] = .object(canary)
      forced = .object(record)
    }
    let forcedResult = validateTwoProcessCoresidencyAndServingHygiene3423(forced)
    #expect(forcedResult.ok == false && forcedResult.forcedThinking)
  }

  @Test func turnTokenValidatesExactMmapAbi() {
    let bytes = tokenBytes()
    #expect(validateMetalTurnTokenRecord3423(bytes, 22, 2))
    #expect(validateMetalTurnTokenRecord3423(bytes, 11, 2) == false)
    #expect(validateMetalTurnTokenRecord3423(bytes, 22, 3) == false)
    #expect(validateMetalTurnTokenRecord3423([UInt8](repeating: 0, count: 66), 22, 2) == false)
    var dirty = bytes; dirty[63] = 1
    #expect(validateMetalTurnTokenRecord3423(dirty, 22, 2) == false)
    var badVersion = bytes; badVersion[0] = 2
    #expect(validateMetalTurnTokenRecord3423(badVersion, 22, 2) == false)
  }
}
