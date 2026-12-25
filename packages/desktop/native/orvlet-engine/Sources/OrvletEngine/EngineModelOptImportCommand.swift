// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// `orvlet-engine import-modelopt --source <folder> --output <folder> [--report <file>]`
/// (specs/modelopt-checkpoint-import-row-2016.md). One JSON receipt on stdout, nothing on the
/// control channel. The conversion itself lives in `NativeModelOptImport`, which is Foundation only
/// so the same code is exercised by the standalone fixture harness.
enum EngineModelOptImportCommand {
  static let usage = "Usage: orvlet-engine import-modelopt --source <folder> --output <folder> [--report <file>]"

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    do {
      var source: String?
      var output: String?
      var reportPath: String?
      var index = 0
      while index < arguments.count {
        switch arguments[index] {
        case "--source": index += 1; source = index < arguments.count ? arguments[index] : nil
        case "--output": index += 1; output = index < arguments.count ? arguments[index] : nil
        case "--report": index += 1; reportPath = index < arguments.count ? arguments[index] : nil
        case "--help", "-h": write(usage); return 0
        default:
          throw CoreFailure(code: "invalid_input", message: "Unknown argument \(arguments[index]).\n\(usage)")
        }
        index += 1
      }
      guard let source, let output else {
        throw CoreFailure(code: "invalid_input", message: "import-modelopt needs --source and --output.")
      }
      let sourceURL = URL(fileURLWithPath: source, isDirectory: true).standardizedFileURL
      let outputURL = URL(fileURLWithPath: output, isDirectory: true).standardizedFileURL
      guard sourceURL.path != outputURL.path, !outputURL.path.hasPrefix(sourceURL.path + "/") else {
        throw CoreFailure(code: "invalid_input", message: "The output folder must not be the source or inside it.")
      }
      guard let configuration = HubModelFiles.json(sourceURL.appendingPathComponent("config.json")) else {
        throw CoreFailure(code: "invalid_input", message: "The source folder has no readable config.json.")
      }
      let sidecar = HubModelFiles.json(sourceURL.appendingPathComponent("hf_quant_config.json"))
      let report = try NativeModelOptImport.convert(source: sourceURL, output: outputURL,
        configuration: configuration, sidecar: sidecar)
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys]
      let data = try encoder.encode(report)
      write(String(decoding: data, as: UTF8.self))
      if let reportPath {
        try data.write(to: URL(fileURLWithPath: reportPath))
      }
      return report.withinBound ? 0 : 1
    } catch {
      let failure = error as? CoreFailure
      write("{\"object\":\"orvlet.modelopt-import\",\"error\":\"\(failure?.code ?? "failed")\","
        + "\"message\":\"\((failure?.message ?? error.localizedDescription).replacingOccurrences(of: "\"", with: "'"))\"}")
      return 1
    }
  }
}
