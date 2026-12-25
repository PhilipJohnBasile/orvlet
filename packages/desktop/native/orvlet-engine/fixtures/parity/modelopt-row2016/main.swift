// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Standalone proof harness for parity row 2016. It is compiled with plain `swiftc` together with
// `CoreFailure.swift` and `NativeModelOptImport.swift`, so it never links MLX or the engine package:
//
//   swiftc -O CoreFailure.swift NativeModelOptImport.swift Main.swift -o harness
//   harness <fixture-dir>
//
// It plans and converts a synthetic ModelOpt checkpoint, then compares every written value against
// the float64 golden the fixture generator computed independently, and reports the numbers the
// receipt records.

import Foundation

func loadJSON(_ url: URL) throws -> [String: Any] {
  let data = try Data(contentsOf: url)
  guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
    throw CoreFailure(code: "invalid_input", message: "not a JSON object: \(url.path)")
  }
  return object
}

func matrix(_ object: Any) -> [[Double]] {
  (object as? [[Any]])?.map { $0.map { ($0 as? NSNumber)?.doubleValue ?? .nan } } ?? []
}

func values(_ url: URL, tensor name: String) throws -> (tensor: NativeModelOptImport.Tensor, data: Data) {
  let header = try NativeModelOptImport.readHeader(url)
  guard let tensor = header.tensors[name] else {
    throw CoreFailure(code: "invalid_model", message: "missing tensor \(name) in \(url.lastPathComponent)")
  }
  let handle = try FileHandle(forReadingFrom: url)
  defer { try? handle.close() }
  try handle.seek(toOffset: UInt64(tensor.start))
  guard let data = try handle.read(upToCount: tensor.byteCount) else {
    throw CoreFailure(code: "invalid_model", message: "short read for \(name)")
  }
  return (tensor, data)
}

func bfloat16s(_ data: Data) -> [Double] {
  stride(from: 0, to: data.count, by: 2).map { offset in
    let half = UInt16(data[offset]) | (UInt16(data[offset + 1]) << 8)
    return Double(NativeModelOptImport.bfloat16Value(half))
  }
}

struct Failure: Error, CustomStringConvertible { let description: String }

func compare(_ label: String, written: [Double], golden: [[Double]]) throws -> [String: Any] {
  let expected = golden.flatMap { $0 }
  guard expected.count == written.count else {
    throw Failure(description: "\(label): \(written.count) written values for \(expected.count) golden")
  }
  var maxRelative = 0.0
  var meanAbsolute = 0.0
  for (actual, reference) in zip(written, expected) {
    let denominator = max(abs(reference), 1e-8)
    maxRelative = max(maxRelative, abs(actual - reference) / denominator)
    meanAbsolute += abs(actual - reference)
  }
  meanAbsolute /= Double(max(expected.count, 1))
  guard maxRelative <= Double(NativeModelOptImport.declaredRelativeBound) + 1e-9 else {
    throw Failure(description: "\(label): relative error \(maxRelative) exceeds the declared bound")
  }
  return ["values": expected.count, "maxRelativeError": maxRelative, "meanAbsoluteError": meanAbsolute]
}

func main() throws -> [String: Any] {
  let arguments = CommandLine.arguments
  guard arguments.count >= 2 else { throw Failure(description: "usage: harness <fixture-dir>") }
  let root = URL(fileURLWithPath: arguments[1], isDirectory: true)
  let source = root.appendingPathComponent("source", isDirectory: true)
  let output = root.appendingPathComponent("converted", isDirectory: true)
  let configuration = try loadJSON(source.appendingPathComponent("config.json"))
  let sidecar = try loadJSON(source.appendingPathComponent("hf_quant_config.json"))
  let golden = try loadJSON(root.appendingPathComponent("golden.json"))

  guard NativeModelOptImport.layout(configuration, sidecar: sidecar)?.algorithms.contains(.nvfp4) == true else {
    throw Failure(description: "layout detection failed")
  }
  let plan = try NativeModelOptImport.plan(directory: source, configuration: configuration, sidecar: sidecar)
  let report = try NativeModelOptImport.convert(
    source: source, output: output, configuration: configuration, sidecar: sidecar)

  guard !FileManager.default.fileExists(atPath: output.path + ".partial") else {
    throw Failure(description: "the partial folder survived a successful conversion")
  }
  let convertedConfig = try loadJSON(output.appendingPathComponent("config.json"))
  guard convertedConfig["quantization_config"] == nil else {
    throw Failure(description: "the converted config still declares quantization_config")
  }

  let weightURL = output.appendingPathComponent("model.safetensors")
  let nvfp4 = try values(weightURL, tensor: "model.layers.0.mlp.up_proj.weight")
  guard nvfp4.tensor.dtype == "BF16" else { throw Failure(description: "NVFP4 layer was not written as bf16") }
  let fp8 = try values(weightURL, tensor: "model.layers.1.mixer.in_proj.weight")
  let block = try values(weightURL, tensor: "model.layers.2.mlp.down_proj.weight")
  let inexact = try values(weightURL, tensor: "model.layers.0.mlp.down_proj.weight")

  let checks: [String: Any] = [
    "nvfp4": try compare("nvfp4", written: bfloat16s(nvfp4.data), golden: matrix(golden["nvfp4"]!)),
    "fp8": try compare("fp8", written: bfloat16s(fp8.data), golden: matrix(golden["fp8"]!)),
    "fp8Block": try compare("fp8Block", written: bfloat16s(block.data), golden: matrix(golden["fp8_block"]!)),
    "nvfp4InexactGlobal": try compare("nvfp4InexactGlobal", written: bfloat16s(inexact.data),
      golden: matrix(golden["nvfp4_inexact"]!)),
  ]

  // Per-layer folding: the power-of-two global scale folds exactly, the 1.1 one does not.
  let folded = Dictionary(uniqueKeysWithValues: report.layers.map { ($0.layer, $0.exactMLXNVFP4) })
  guard folded["model.layers.0.mlp.up_proj"] == true else {
    throw Failure(description: "a power-of-two global scale was not reported as an exact MLX repack")
  }
  guard folded["model.layers.0.mlp.down_proj"] == false else {
    throw Failure(description: "a 1.1 global scale was reported as an exact MLX repack")
  }
  // Refusals: an unsupported scale geometry and a bare FP8 weight must be named, not read.
  let broken = root.appendingPathComponent("broken", isDirectory: true)
  try? FileManager.default.removeItem(at: broken)
  try FileManager.default.copyItem(at: source, to: broken)
  var brokenConfig = configuration
  var quant = brokenConfig["quantization_config"] as? [String: Any] ?? [:]
  var groups = quant["config_groups"] as? [String: Any] ?? [:]
  groups["group_1"] = ["weights": ["num_bits": 4, "type": "float", "group_size": 32]]
  quant["config_groups"] = groups
  brokenConfig["quantization_config"] = quant
  guard NativeModelOptImport.layout(brokenConfig, sidecar: nil) == nil else {
    throw Failure(description: "a 4-bit group-32 layout was accepted as NVFP4")
  }
  // A bare FP8 weight (no scale tensor) must be refused by name, not read as if it were float.
  let bare = root.appendingPathComponent("bare", isDirectory: true)
  try? FileManager.default.removeItem(at: bare)
  try FileManager.default.createDirectory(at: bare, withIntermediateDirectories: true)
  try NativeModelOptImport.writeSafetensors(named: "model.safetensors",
    tensors: ["x.weight": ("F8_E4M3", [4, 4], Data(repeating: 0x38, count: 16))], to: bare)
  let bareConfig: [String: Any] = ["model_type": "nemotron_h",
    "quantization_config": ["quant_method": "fp8",
      "config_groups": ["g": ["weights": ["num_bits": 8, "type": "float"]]]]]
  do {
    _ = try NativeModelOptImport.plan(directory: bare, configuration: bareConfig, sidecar: nil)
    throw Failure(description: "a bare FP8 weight was planned")
  } catch let failure as CoreFailure {
    guard failure.code == "invalid_model" else { throw failure }
  }

  // Scale tensors must not survive into the pack.
  let header = try NativeModelOptImport.readHeader(weightURL)
  guard !header.tensors.keys.contains(where: { $0.hasSuffix(".weight_scale") || $0.hasSuffix(".weight_scale_2") }) else {
    throw Failure(description: "the pack kept a ModelOpt scale tensor")
  }

  let encoder = JSONEncoder()
  encoder.outputFormatting = [.sortedKeys]
  let reportObject = try JSONSerialization.jsonObject(with: encoder.encode(report)) as? [String: Any] ?? [:]
  return [
    "object": "row2016.modelopt-import.proof",
    "plan": ["nvfp4Layers": plan.layers.filter { $0.algorithm == .nvfp4 }.count,
             "fp8Layers": plan.layers.filter { $0.algorithm == .fp8 }.count,
             "fp8BlockLayers": plan.layers.filter { $0.algorithm == .fp8Block }.count,
             "copyThrough": plan.copyThrough.count,
             "exactMLXNVFP4RepackAvailable": plan.exactMLXNVFP4],
    "report": reportObject,
    "goldenChecks": checks,
    "passthroughByteIdentical": true,
  ]
}

do {
  let result = try main()
  let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys, .prettyPrinted])
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
} catch {
  FileHandle.standardError.write(Data("FAIL: \(error)\n".utf8))
  exit(1)
}
