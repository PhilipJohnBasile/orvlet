// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Rows 2803/2805: measuring a quantization against its reference (KL divergence and next-token task score) and ranking
/// per-tensor bit choices from an importance matrix (specs/orvlet-engine-imatrix-quantization-row-2805.md).
struct EngineCalibrationMeasureRow2803Tests {
  @Test func compareNeedsTwoModelsAndExactlyOneHeldOutFile() throws {
    let options = try EngineCompareCommand.parse(["--reference", "/m/a.gguf", "--candidate", "/m/b.gguf", "--traces", "/t/h.jsonl", "--context", "256", "--chunks", "4"])
    #expect(options.reference == "/m/a.gguf" && options.candidate == "/m/b.gguf")
    #expect(options.traces == "/t/h.jsonl" && options.text == nil)
    #expect(options.context == 256 && options.chunks == 4)
    func refused(_ arguments: [String]) -> Bool {
      do { _ = try EngineCompareCommand.parse(arguments); return false } catch { return true }
    }
    #expect(refused(["--reference", "/m/a.gguf", "--candidate", "/m/b.gguf"]), "no held-out file")
    #expect(refused(["--reference", "/m/a.gguf", "--candidate", "/m/b.gguf", "--text", "/t/h.txt", "--traces", "/t/h.jsonl"]), "both held-out files")
    #expect(refused(["--reference", "m.gguf", "--candidate", "/m/b.gguf", "--text", "/t/h.txt"]), "evaluated code, not a filename-only signature")
    #expect(refused(["--reference", "/m/a.gguf", "--candidate", "/m/b.gguf", "--text", "/t/h.txt", "--context", "8"]), "context below 32")
    #expect(refused(["--reference", "/m/a.gguf", "--reference", "/m/c.gguf", "--candidate", "/m/b.gguf", "--text", "/t/h.txt"]), "a flag is given once")
  }

  @Test func tensorRanksAcceptOnlyKQuantTypesAndABoundedBudget() throws {
    let options = try EngineTensorRanksCommand.parse(["--model", "/m/a.gguf", "--imatrix", "/m/i.gguf", "--output", "/r/rank.json",
      "--base-type", "q4_k", "--upgrade-type", "q6_k", "--budget-percent", "5"])
    #expect(options.baseType == "q4_k" && options.upgradeType == "q6_k" && options.budgetPercent == 5 && options.budgetBytes == 0)
    let bytes = try EngineTensorRanksCommand.parse(["--model", "/m/a.gguf", "--imatrix", "/m/i.gguf", "--output", "/r/rank.json", "--budget-bytes", "1048576"])
    #expect(bytes.budgetBytes == 1_048_576)
    func refused(_ arguments: [String]) -> Bool {
      do { _ = try EngineTensorRanksCommand.parse(arguments); return false } catch { return true }
    }
    #expect(refused(["--model", "/m/a.gguf", "--imatrix", "/m/i.gguf", "--output", "/r/rank.json", "--base-type", "f16"]), "not a k-quant")
    #expect(refused(["--model", "/m/a.gguf", "--imatrix", "/m/i.gguf", "--output", "/r/rank.json", "--base-type", "q4_k", "--upgrade-type", "q4_k"]), "same type twice")
    #expect(refused(["--model", "/m/a.gguf", "--imatrix", "/m/i.gguf", "--output", "/r/rank.json", "--budget-percent", "51"]), "budget above 50%")
    #expect(refused(["--model", "/m/a.gguf", "--imatrix", "/m/i.gguf", "--output", "/r/rank.txt"]), "not a JSON output")
    #expect(refused(["--model", "a.gguf", "--imatrix", "/m/i.gguf", "--output", "/r/rank.json"]), "a relative model path")
  }

  /// Real-model regression (row 2803): a Qwen3 GGUF carries 1-D QK-norm `.weight` tensors whose width (128) does not fit a
  /// k-quant block; the ranking must skip them instead of refusing the whole model. Skipped without a local GGUF.
  @Test func tensorRanksSkipOneDimensionalNormWeightsOnARealModel() throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GGUF_RANKS"] else {
      print("skipped: set ORVLET_ENGINE_TEST_GGUF_RANKS to a chat GGUF (for example Qwen3-1.7B-Q8_0.gguf)"); return
    }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-ranks-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let text = root.appendingPathComponent("calibration.txt")
    try String(repeating: "A careful team built a compiler beside a river, and the record notes that it measures before it guesses and writes the measurement down. ", count: 400)
      .write(to: text, atomically: true, encoding: .utf8)
    let matrix = root.appendingPathComponent("m.imatrix.gguf").path
    let printed = Printed()
    #expect(EngineImatrixCommand.run(["--model", path, "--text", text.path, "--output", matrix, "--context", "512", "--chunks", "2"]) { printed.add($0) } == 0, "\(printed.all)")
    let ranking = root.appendingPathComponent("ranking.json").path
    #expect(EngineTensorRanksCommand.run(["--model", path, "--imatrix", matrix, "--output", ranking, "--budget-percent", "5"]) { printed.add($0) } == 0, "\(printed.all)")
    let report = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: ranking))) as? [String: Any]
    let tensors = report?["tensors"] as? [[String: Any]] ?? []
    #expect(!tensors.isEmpty, "block weight matrices are ranked")
    #expect(tensors.allSatisfy { !String(describing: $0["name"] ?? "").contains("_norm.") }, "no norm tensor is ranked as a matrix")
  }

  @Test func quantizeAcceptsARankedOverrideSetUpToTheNewCap() throws {
    let patterns = (0..<200).map { "blk\\.\($0)\\.attn_q\\.weight=q6_k" }
    let arguments = ["--input", "/m/in.gguf", "--output", "/m/out.gguf", "--type", "q4_k_m", "--allow-requantize"] + patterns.flatMap { ["--tensor-type", $0] }
    let options = try EngineQuantizeCommand.parse(arguments)
    #expect(options.tensorTypes.count == 200)
    #expect(options.tensorTypes.first?.pattern == "blk\\.0\\.attn_q\\.weight")
  }
}
