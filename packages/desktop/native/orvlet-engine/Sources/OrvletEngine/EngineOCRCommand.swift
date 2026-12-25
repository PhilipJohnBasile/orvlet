// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// The result of one OCR page.
struct NativeOCRPageResult: Sendable {
  /// The pages as Markdown, layout tags and page markers removed.
  let text: String
  /// The decoded tokens as generated, special tokens kept.
  let rawText: String
  let pageTexts: [String]
  let generatedIds: [Int]
  let promptTokens: Int
  let imageTokens: Int
  let generatedTokens: Int
  let cropGrid: (width: Int, height: Int)
  let pages: Int
  /// `ring-window` (Unlimited-OCR 1) or `dash` (Unlimited-OCR-2).
  let attention: String
  let loadSeconds: Double
  let prefillSeconds: Double
  let decodeSeconds: Double
  let stoppedOnEndOfSequence: Bool
}

/// Reads one page image with the native Unlimited-OCR path (specs/native-ocr-unlimited-row2412.md).
enum NativeUnlimitedOCRRunner {
  /// Stage trace on stderr when ORVLET_OCR_TRACE is set.
  static func trace(_ stage: String) {
    guard ProcessInfo.processInfo.environment["ORVLET_OCR_TRACE"] != nil else { return }
    try? FileHandle.standardError.write(contentsOf: Data("[ocr] \(stage)\n".utf8))
  }
  static let defaultPrompt = "Free OCR."

  static func read(
    modelDirectory: URL, pages: [Data], prompt: String?, maxTokens: Int, budget: NativeOCRPageBudget,
    options: NativeOCRDecodeOptions = NativeOCRDecodeOptions()
  ) async throws -> NativeOCRPageResult {
    // The configuration is a small JSON file; reading it first tells which checkpoint generation this is.
    let config = try NativeUnlimitedOCRConfig.load(directory: modelDirectory)
    if let dash = config.dash {
      return try readDash(
        modelDirectory: modelDirectory, config: config, dash: dash, pages: pages, prompt: prompt ?? defaultDashPrompt,
        maxTokens: maxTokens, budget: budget, options: options)
    }
    guard pages.count == 1, let page = pages.first else {
      throw CoreFailure(code: "invalid_input", message: "This checkpoint reads one page per call; \(pages.count) were given.")
    }
    let prompt = prompt ?? defaultPrompt
    // Admission comes first: only the encoded header is read, so an over-budget page costs nothing.
    let size = try NativeOCRPageReader.dimensions(of: page)
    let plan = try NativeOCRPagePlan.admit(width: size.width, height: size.height, budget: budget)
    guard (1...65_536).contains(maxTokens) else {
      throw CoreFailure(code: "invalid_input", message: "max-tokens must be between 1 and 65536.")
    }
    trace("admitted \(plan.imageTokens) tokens")
    let loadStart = Date()
    let tokenizer = try NativeOCRTokenizer(directory: modelDirectory)
    trace("tokenizer")
    let model = try NativeUnlimitedOCRLoader.load(directory: modelDirectory, config: config)
    let loadSeconds = Date().timeIntervalSince(loadStart)
    trace("model loaded")

    let views = try NativeOCRPageReader.views(of: page, plan: plan)
    trace("views")
    // Prompt layout: <bos> + text before the image + image tokens + text after the image.
    let before = [config.bosTokenId] + (try encode(tokenizer, ""))
    let after = try encode(tokenizer, prompt)
    trace("ids \(after)")
    trace("encoded \(before.count) \(after.count)")
    let rows = model.imageEmbeddings(global: views.global, crops: views.crops, cropGrid: plan.cropGrid)
    eval(rows)
    trace("image rows \(rows.shape)")
    guard rows.dim(0) == plan.imageTokens else {
      throw CoreFailure(
        code: "internal_error",
        message: "The vision towers produced \(rows.dim(0)) rows for \(plan.imageTokens) image tokens.")
    }
    let embed = model.language.model.embed
    let head = embed(MLXArray(before).reshaped(1, -1))[0]
    let tail = embed(MLXArray(after).reshaped(1, -1))[0]
    var embeddings = concatenated([head, rows.asType(head.dtype), tail], axis: 0).reshaped(1, -1, config.hiddenSize)

    if let override = ProcessInfo.processInfo.environment["ORVLET_OCR_EMBEDDINGS"], let loaded = try? loadArrays(url: URL(fileURLWithPath: override))["emb"] {
      embeddings = loaded.asType(embeddings.dtype)  // diagnostics: feed reference embeddings
    }
    let promptTokens = before.count + plan.imageTokens + after.count

    let caches = (0..<config.layers).map { _ in NativeUnlimitedOCRCache(window: config.slidingWindow) }
    trace("embeddings \(embeddings.shape)")
    let prefillStart = Date()
    var hidden = model.language.model(embeddings: embeddings, caches: caches)
    let firstLogits = model.language.lmHead(hidden[0..., (hidden.dim(1) - 1)..., 0...]).asType(.float32)
    var next = argMax(firstLogits, axis: -1).reshaped(-1)
    eval(next)
    if let layers = ProcessInfo.processInfo.environment["ORVLET_OCR_LAYERS"] {
      try? save(arrays: NativeOCRTextModel.debugLayers, url: URL(fileURLWithPath: layers))
    }
    if let dump = ProcessInfo.processInfo.environment["ORVLET_OCR_DUMP"] {
      try? save(arrays: ["embeddings": embeddings.asType(.float32), "logits": firstLogits, "rows": rows.asType(.float32), "hidden": hidden.asType(.float32)], url: URL(fileURLWithPath: dump))
    }
    let prefillSeconds = Date().timeIntervalSince(prefillStart)

    let decodeStart = Date()
    var generated = [Int]()
    var ended = false
    while generated.count < maxTokens {
      let token = next.item(Int.self)
      if token == config.eosTokenId { ended = true; break }
      generated.append(token)
      if generated.count >= maxTokens { break }
      hidden = model.language.model(
        embeddings: embed(MLXArray([token]).reshaped(1, 1)), caches: caches)
      next = argMax(model.language.lmHead(hidden[0..., (hidden.dim(1) - 1)..., 0...]), axis: -1).reshaped(-1)
      eval(next)
    }
    let decodeSeconds = Date().timeIntervalSince(decodeStart)
    let text = tokenizer.decode(generated)
    return NativeOCRPageResult(
      text: text, rawText: text, pageTexts: [text], generatedIds: generated, promptTokens: promptTokens,
      imageTokens: plan.imageTokens, generatedTokens: generated.count, cropGrid: plan.cropGrid, pages: 1,
      attention: "ring-window", loadSeconds: loadSeconds,
      prefillSeconds: prefillSeconds, decodeSeconds: decodeSeconds, stoppedOnEndOfSequence: ended)
  }

  private static func encode(_ tokenizer: NativeOCRTokenizer, _ text: String) throws -> [Int] {
    tokenizer.encode(text)
  }
}

/// `orvlet-engine ocr --model <folder> --image <file> [--image <file> ...] [--prompt <text>] [--max-tokens <n>]
///  [--max-source-pixels <n>] [--max-image-tokens <n>] [--max-payload-pixels <n>] [--output <file>]
///  [--no-repeat-ngram <n>] [--ngram-window <n>] [--max-page-tokens <n>] [--crops on|off]`
/// prints one JSON object. A page over a budget exits 3 with a `page_too_large` error before the model loads.
/// `orvlet-engine ocr --model <folder> --job <folder>` runs one media tool job (orvlet.media-tool/1, document
/// modality): the page images named by `request.json` become `out/page.md`, with a `report.json`.
enum EngineOCRCommand {
  static let usage =
    "Usage: orvlet-engine ocr --model <folder> (--image <file> [--image <file> ...] | --job <folder>) [--prompt <text>] [--max-tokens <n>] [--output <file>] [--max-source-pixels <n>] [--max-image-tokens <n>] [--max-payload-pixels <n>] [--no-repeat-ngram <n>] [--ngram-window <n>] [--max-page-tokens <n>] [--crops on|off]"

  private static func json(_ object: [String: Any]) -> String? {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return nil }
    return String(data: data, encoding: .utf8)
  }

  /// Runs the read on a detached task and waits for it (the command line is synchronous).
  private static func read(
    directory: URL, pages: [Data], prompt: String?, maxTokens: Int, budget: NativeOCRPageBudget, options: NativeOCRDecodeOptions
  ) -> Result<NativeOCRPageResult, Error> {
    final class Box: @unchecked Sendable { var result: Result<NativeOCRPageResult, Error>? }
    let box = Box()
    let done = DispatchSemaphore(value: 0)
    Task.detached {
      do {
        box.result = .success(
          try await NativeUnlimitedOCRRunner.read(
            modelDirectory: directory, pages: pages, prompt: prompt, maxTokens: maxTokens, budget: budget, options: options))
      } catch { box.result = .failure(error) }
      done.signal()
    }
    done.wait()
    return box.result ?? .failure(CoreFailure(code: "internal_error", message: "The OCR task ended without a result."))
  }

  private static func summary(_ result: NativeOCRPageResult, model: String) -> [String: Any] {
    [
      "object": "orvlet.ocr.page", "model": model, "text": result.text, "rawText": result.rawText,
      "pageTexts": result.pageTexts, "pages": result.pages, "attention": result.attention,
      "promptTokens": result.promptTokens, "imageTokens": result.imageTokens,
      "generatedTokens": result.generatedTokens, "cropGrid": [result.cropGrid.width, result.cropGrid.height],
      "stoppedOnEndOfSequence": result.stoppedOnEndOfSequence, "loadSeconds": result.loadSeconds,
      "prefillSeconds": result.prefillSeconds, "decodeSeconds": result.decodeSeconds,
      "peakMemoryBytes": MLX.Memory.peakMemory,
    ]
  }

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    var model: String?
    var images = [String]()
    var job: String?
    var output: String?
    var prompt: String?
    var maxTokens = 2048
    var maxTokensGiven = false
    var budget = NativeOCRPageBudget()
    var options = NativeOCRDecodeOptions()
    func fail(_ code: String, _ message: String, status: Int32) -> Int32 {
      if let text = json(["object": "orvlet.ocr.error", "code": code, "message": message]) { write(text) }
      return status
    }
    var index = 0
    while index < arguments.count {
      let argument = arguments[index]
      func value() -> String? {
        index += 1
        return index < arguments.count ? arguments[index] : nil
      }
      switch argument {
      case "--model": model = value()
      case "--image": if let path = value() { images.append(path) }
      case "--job": job = value()
      case "--output": output = value()
      case "--prompt": prompt = value() ?? prompt
      case "--max-tokens":
        maxTokens = Int(value() ?? "") ?? 0
        maxTokensGiven = true
      case "--max-source-pixels": budget.maximumSourcePixels = Int(value() ?? "") ?? 0
      case "--max-image-tokens": budget.maximumImageTokens = Int(value() ?? "") ?? 0
      case "--max-payload-pixels": budget.maximumPayloadPixels = Int(value() ?? "") ?? 0
      case "--no-repeat-ngram": options.noRepeatNgram = Int(value() ?? "") ?? -1
      case "--ngram-window": options.ngramWindow = Int(value() ?? "") ?? -1
      case "--max-page-tokens": options.maximumPageTokens = Int(value() ?? "") ?? -1
      case "--crops":
        switch value() {
        case "on": options.crops = true
        case "off": options.crops = false
        default: return fail("invalid_input", "--crops takes on or off. \(usage)", status: 2)
        }
      case "--help", "-h": write(usage); return 0
      default: return fail("invalid_input", "Unknown argument \(argument). \(usage)", status: 2)
      }
      index += 1
    }
    guard let model, !images.isEmpty || job != nil, images.isEmpty || job == nil else { return fail("invalid_input", usage, status: 2) }
    guard budget.maximumSourcePixels > 0, budget.maximumImageTokens > 0, budget.maximumPayloadPixels > 0 else {
      return fail("invalid_input", "Budgets must be positive integers.", status: 2)
    }
    let directory = URL(fileURLWithPath: model, isDirectory: true).standardizedFileURL
    if let job {
      return runJob(
        URL(fileURLWithPath: job, isDirectory: true), directory: directory, prompt: prompt, maxTokens: maxTokensGiven ? maxTokens : 8192,
        budget: budget, options: options, write: write)
    }
    var pages = [Data]()
    for image in images {
      guard let page = try? Data(contentsOf: URL(fileURLWithPath: image)), page.count <= EngineImageLimits.maximumImageBytes * 4 else {
        return fail("invalid_input", "The page file \(URL(fileURLWithPath: image).lastPathComponent) is missing, unreadable or over 40 MB.", status: 2)
      }
      pages.append(page)
    }
    switch read(directory: directory, pages: pages, prompt: prompt, maxTokens: maxTokens, budget: budget, options: options) {
    case .success(let result):
      if let output {
        do { try Data((result.text + "\n").utf8).write(to: URL(fileURLWithPath: output), options: .atomic) } catch {
          return fail("invalid_input", "The output file could not be written: \(error.localizedDescription)", status: 2)
        }
      }
      var object = summary(result, model: directory.lastPathComponent)
      if ProcessInfo.processInfo.environment["ORVLET_OCR_TOKEN_IDS"] != nil { object["generatedIds"] = result.generatedIds }
      guard let text = json(object) else { return fail("internal_error", "The result could not be encoded.", status: 1) }
      write(text)
      return 0
    case .failure(let error):
      if let failure = error as? CoreFailure { return fail(failure.code, failure.message, status: failure.code == "page_too_large" ? 3 : 1) }
      return fail("internal_error", error.localizedDescription, status: 1)
    }
  }

  /// One media tool job: `request.json` names the page images inside the job folder; the Markdown goes to `out/page.md`.
  private static func runJob(
    _ job: URL, directory: URL, prompt: String?, maxTokens: Int, budget: NativeOCRPageBudget, options: NativeOCRDecodeOptions,
    write: (String) -> Void
  ) -> Int32 {
    let root = job.resolvingSymlinksInPath().standardizedFileURL
    let out = root.appendingPathComponent("out", isDirectory: true)
    var report: [String: Any] = [
      "contract": "orvlet.media-tool/1", "kind": "document", "engine": "orvlet-engine ocr (native MLX)",
      "model": directory.lastPathComponent, "startedAt": ISO8601DateFormatter().string(from: Date()),
    ]
    func finish(_ status: Int32) -> Int32 {
      report["finishedAt"] = ISO8601DateFormatter().string(from: Date())
      if let data = try? JSONSerialization.data(withJSONObject: report, options: [.sortedKeys, .prettyPrinted]) {
        try? data.write(to: root.appendingPathComponent("report.json"), options: .atomic)
      }
      return status
    }
    func refuse(_ message: String) -> Int32 {
      if let names = try? FileManager.default.contentsOfDirectory(atPath: out.path) {
        for name in names { try? FileManager.default.removeItem(at: out.appendingPathComponent(name)) }
      }
      report["ok"] = false
      report["error"] = String(message.prefix(1500))
      try? FileHandle.standardError.write(contentsOf: Data((message + "\n").utf8))
      return finish(1)
    }
    do { try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true) } catch {
      return refuse("The job folder has no writable out folder.")
    }
    guard let data = try? Data(contentsOf: root.appendingPathComponent("request.json")), data.count <= 1 << 20,
      let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      (request["contract"] as? String) == "orvlet.media-tool/1", let inputs = request["inputs"] as? [String], !inputs.isEmpty
    else { return refuse("The request needs a page image.") }
    var pages = [Data]()
    for input in inputs {
      let file = root.appendingPathComponent(input).resolvingSymlinksInPath().standardizedFileURL
      guard file.path.hasPrefix(root.path + "/"), let page = try? Data(contentsOf: file),
        page.count <= EngineImageLimits.maximumImageBytes * 4
      else { return refuse("A page image is not a readable file inside the job folder.") }
      pages.append(page)
    }
    // The Create tab's prompt is free text for other parsers; this checkpoint has one trained instruction.
    switch read(directory: directory, pages: pages, prompt: prompt, maxTokens: maxTokens, budget: budget, options: options) {
    case .success(let result):
      guard !result.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        return refuse("The model returned no text for this page.")
      }
      do { try Data((result.text + "\n").utf8).write(to: out.appendingPathComponent("page.md"), options: .atomic) } catch {
        return refuse("The Markdown could not be written: \(error.localizedDescription)")
      }
      var details = summary(result, model: directory.lastPathComponent)
      for key in ["object", "text", "rawText", "pageTexts"] { details.removeValue(forKey: key) }
      report.merge(details) { $1 }
      report["ok"] = true
      return finish(0)
    case .failure(let error):
      return refuse((error as? CoreFailure)?.message ?? error.localizedDescription)
    }
  }
}
