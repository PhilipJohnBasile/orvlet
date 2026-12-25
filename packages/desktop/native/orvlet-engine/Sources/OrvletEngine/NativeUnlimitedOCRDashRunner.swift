// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN

/// Decoding limits of an Unlimited-OCR-2 read (specs/native-ocr-unlimited-row2412.md, "Unlimited-OCR-2").
struct NativeOCRDecodeOptions: Sendable, Equatable {
  /// A repeated n-gram of this length inside the window is refused; 0 turns the rule off.
  var noRepeatNgram = 35
  /// Tokens the n-gram rule looks back over; 0 picks 128 for one page and 1024 for several.
  var ngramWindow = 0
  /// Tokens one page may produce before the next page marker (or the end) is forced; 0 turns the cap off.
  var maximumPageTokens = 20_000
  /// Tiles for a single page and one view per page for several when nil; true or false forces either.
  var crops: Bool?
  static let maximumPages = 64
}

/// Keeps the output to one `<PAGE>` section per input page.
struct NativeOCRPageGuard {
  let expectedPages: Int
  let pageToken: Int
  let endToken: Int
  let maximumPageTokens: Int
  private(set) var markers = 0
  private(set) var pageLength = 0

  enum Rule: Equatable { case free, forbidEnd, force(Int) }

  mutating func accept(_ token: Int) {
    if token == pageToken {
      markers += 1
      pageLength = 0
    } else {
      pageLength += 1
    }
  }

  var rule: Rule {
    guard expectedPages > 0 else { return .free }
    if markers > expectedPages { return .force(endToken) }
    if maximumPageTokens > 0, pageLength >= maximumPageTokens { return .force(markers < expectedPages ? pageToken : endToken) }
    return markers < expectedPages ? .forbidEnd : .free
  }
}

enum NativeOCRRepeatRule {
  /// Tokens that would complete an n-gram already present in the last `window` generated tokens.
  static func banned(_ generated: [Int], size: Int, window: Int, allowed: Set<Int>) -> Set<Int> {
    guard size > 0, generated.count >= size else { return [] }
    let prefix = generated.suffix(size - 1)
    let start = max(0, generated.count - window)
    let end = generated.count - size + 1
    var banned = Set<Int>()
    var index = start
    while index < end {
      if generated[index..<(index + size - 1)].elementsEqual(prefix) { banned.insert(generated[index + size - 1]) }
      index += 1
    }
    return banned.subtracting(allowed)
  }
}

/// Turns the decoded layout text into Markdown (specs/native-ocr-unlimited-row2412.md, "Markdown output").
/// Unlimited-OCR-2 writes one `<BLOCK>label[<LEVELn>][x1, y1, x2, y2]<FORK>content` per page region.
enum NativeOCRMarkdown {
  private static func regex(_ pattern: String) -> NSRegularExpression {
    // The patterns are fixed and valid.
    try! NSRegularExpression(pattern: pattern, options: [.dotMatchesLineSeparators])
  }
  private static let reference = regex(#"<\|ref\|>(.*?)<\|/ref\|><\|det\|>.*?<\|/det\|>"#)
  private static let detection = regex(#"<\|det\|>\s*[A-Za-z_][\w-]*\s*\[[^\]]+\]\s*<\|/det\|>"#)
  private static let blankRuns = regex(#"\n{3,}"#)
  /// `label`, optional `<LEVELn>`, optional box, before `<FORK>`.
  private static let header = regex(#"^\s*([A-Za-z_][\w-]*)?\s*(?:<LEVEL(\d+)>)?\s*(?:\[[^\]]*\])?\s*$"#)
  private static let tableRow = regex(#"<tr>(.*?)</tr>"#)
  private static let tableCell = regex(#"<td>(.*?)</td>"#)

  /// Splits the decoded text at the page markers and turns each page into Markdown.
  static func pages(_ raw: String) -> [String] {
    var parts = raw.components(separatedBy: "<PAGE>")
    if parts.count > 1 { parts.removeFirst() }
    return parts.map(clean)
  }

  static func clean(_ page: String) -> String {
    var text = page
    for pattern in [reference, detection] {
      text = pattern.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: "")
    }
    if text.contains("<BLOCK>") {
      var blocks = text.components(separatedBy: "<BLOCK>")
      let lead = blocks.removeFirst().trimmingCharacters(in: .whitespacesAndNewlines)
      text = ([lead] + blocks.map(block)).filter { !$0.isEmpty }.joined(separator: "\n\n")
    }
    text = text.replacingOccurrences(of: "\\coloneqq", with: ":=").replacingOccurrences(of: "\\eqqcolon", with: "=:")
    text = blankRuns.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: "\n\n")
    return text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// One region: a title becomes a heading of its level, a simple table a pipe table, a figure is dropped,
  /// anything else stays as text. Nested `<CHILD>` parts become separate lines.
  private static func block(_ value: String) -> String {
    let parts = value.components(separatedBy: "<FORK>")
    let head = parts.count > 1 ? parts[0] : ""
    let content = (parts.count > 1 ? parts.dropFirst().joined(separator: "") : value)
      .replacingOccurrences(of: "<CHILD>", with: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    var label = "", level = 0
    if let match = header.firstMatch(in: head, range: NSRange(head.startIndex..., in: head)) {
      if let range = Range(match.range(at: 1), in: head) { label = head[range].lowercased() }
      if let range = Range(match.range(at: 2), in: head) { level = Int(head[range]) ?? 0 }
    }
    if ["image", "figure", "chart", "seal"].contains(label) { return content.contains("<table>") ? table(content) : "" }
    if content.isEmpty { return "" }
    if label.contains("title") {
      let hashes = String(repeating: "#", count: min(6, max(1, level == 0 ? 1 : level)))
      return hashes + " " + content.replacingOccurrences(of: "\n", with: " ")
    }
    if label == "table" || content.hasPrefix("<table>") { return table(content) }
    return content
  }

  /// A table without merged cells as a pipe table (first row as the header); any other table stays HTML.
  static func table(_ html: String) -> String {
    let trimmed = html.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix("<table>"), trimmed.hasSuffix("</table>"), !trimmed.contains("colspan"), !trimmed.contains("rowspan")
    else { return trimmed }
    let body = String(trimmed.dropFirst("<table>".count).dropLast("</table>".count))
    var rows = [[String]]()
    for row in tableRow.matches(in: body, range: NSRange(body.startIndex..., in: body)) {
      guard let range = Range(row.range(at: 1), in: body) else { continue }
      let cells = String(body[range])
      rows.append(
        tableCell.matches(in: cells, range: NSRange(cells.startIndex..., in: cells)).compactMap { cell in
          Range(cell.range(at: 1), in: cells).map {
            cells[$0].replacingOccurrences(of: "\n", with: " ").replacingOccurrences(of: "|", with: "\\|")
              .trimmingCharacters(in: .whitespaces)
          }
        })
    }
    let width = rows.map(\.count).max() ?? 0
    guard width > 0, rows.count > 0 else { return trimmed }
    func line(_ cells: [String]) -> String { "| " + (cells + [String](repeating: "", count: width - cells.count)).joined(separator: " | ") + " |" }
    return ([line(rows[0]), "|" + [String](repeating: " --- |", count: width).joined()] + rows.dropFirst().map(line)).joined(separator: "\n")
  }
}

extension NativeUnlimitedOCRRunner {
  static let defaultDashPrompt = "Multi page parsing."

  /// Reads pages with Unlimited-OCR-2: the prompt is one `<PAGE>` marker and image per page, then the instruction.
  static func readDash(
    modelDirectory: URL, config: NativeUnlimitedOCRConfig, dash: NativeOCRDashConfig, pages: [Data], prompt: String,
    maxTokens: Int, budget: NativeOCRPageBudget, options: NativeOCRDecodeOptions
  ) throws -> NativeOCRPageResult {
    guard (1...NativeOCRDecodeOptions.maximumPages).contains(pages.count) else {
      throw CoreFailure(
        code: "invalid_input", message: "A read takes 1 to \(NativeOCRDecodeOptions.maximumPages) page images; \(pages.count) were given.")
    }
    guard (1...65_536).contains(maxTokens) else {
      throw CoreFailure(code: "invalid_input", message: "max-tokens must be between 1 and 65536.")
    }
    guard options.noRepeatNgram >= 0, options.ngramWindow >= 0, options.maximumPageTokens >= 0 else {
      throw CoreFailure(code: "invalid_input", message: "Decoding limits must not be negative.")
    }
    // The engine places one page marker and image run per page; the instruction is plain text.
    guard !prompt.contains("<image>"), !prompt.contains("<PAGE>") else {
      throw CoreFailure(code: "invalid_input", message: "The instruction must not contain <image> or <PAGE>; the engine adds one per page.")
    }
    // Admission comes first: only the encoded headers are read, so an over-budget page costs nothing.
    let cropping = options.crops ?? (pages.count == 1)
    let plans = try pages.map { page -> NativeOCRPagePlan in
      let size = try NativeOCRPageReader.dimensions(of: page)
      return try NativeOCRPagePlan.admit(
        width: size.width, height: size.height, budget: budget, crops: cropping, maximumCrops: dash.maximumCrops)
    }
    let imageTokens = plans.reduce(0) { $0 + $1.imageTokens }
    trace("admitted \(imageTokens) tokens on \(pages.count) pages")
    let loadStart = Date()
    let tokenizer = try NativeOCRTokenizer(directory: modelDirectory)
    let model = try NativeUnlimitedOCRLoader.load(directory: modelDirectory, config: config)
    let loadSeconds = Date().timeIntervalSince(loadStart)
    trace("model loaded")

    // Prompt: <bos>, then per page the marker and its image tokens, then the instruction.
    let instruction = tokenizer.encode(prompt)
    var ids = [config.bosTokenId]
    for plan in plans {
      ids.append(dash.pageTokenId)
      ids.append(contentsOf: [Int](repeating: dash.imageTokenId, count: plan.imageTokens))
    }
    ids.append(contentsOf: instruction)
    let embed = model.language.model.embed
    let text = embed(MLXArray(ids.map { Int32($0) }).reshaped(1, -1))[0]
    // Text rows outside the image runs, vision rows inside them.
    var pieces = [text[0..<1]]
    var position = 1  // after <bos>
    for (page, plan) in zip(pages, plans) {
      let views = try NativeOCRPageReader.views(of: page, plan: plan)
      if position == 1, ProcessInfo.processInfo.environment["ORVLET_OCR_LAYERS"] != nil {
        // Diagnostics: the first page's views (NHWC) for the comparison with the reference preprocessing.
        NativeOCRTextModel.debugLayers["views_global"] = views.global.asType(.float32)
        if let crops = views.crops { NativeOCRTextModel.debugLayers["views_crop"] = crops.asType(.float32) }
      }
      let rows = model.imageEmbeddings(global: views.global, crops: views.crops, cropGrid: plan.cropGrid)
      eval(rows)
      guard rows.dim(0) == plan.imageTokens else {
        throw CoreFailure(
          code: "internal_error", message: "The vision towers produced \(rows.dim(0)) rows for \(plan.imageTokens) image tokens.")
      }
      pieces.append(text[position..<(position + 1)])  // the page marker
      pieces.append(rows.asType(text.dtype))
      position += 1 + plan.imageTokens
    }
    pieces.append(text[position...])
    var embeddings = concatenated(pieces, axis: 0).reshaped(1, -1, config.hiddenSize)
    if let override = ProcessInfo.processInfo.environment["ORVLET_OCR_EMBEDDINGS"],
      let loaded = try? loadArrays(url: URL(fileURLWithPath: override))["emb"]
    {
      embeddings = loaded.asType(embeddings.dtype)  // diagnostics: feed reference embeddings
    }
    guard embeddings.dim(1) == ids.count else {
      throw CoreFailure(code: "internal_error", message: "The prompt has \(ids.count) tokens but \(embeddings.dim(1)) embedding rows.")
    }
    eval(embeddings)
    trace("embeddings \(embeddings.shape)")

    let layout = try NativeOCRPageLayout(ids: ids, config: dash)
    let rotary = NativeOCRPageRotary(headDim: config.hiddenSize / config.heads, config: dash)
    let caches = (0..<config.layers).map { _ in NativeOCRDashCache() }
    let prefillStart = Date()
    let tables = rotary.tables(offsets: layout.tokenOffsets, buckets: layout.pageBuckets)
    let prefill = NativeOCRDashStep(
      cos: tables.cos, sin: tables.sin, position: 0, candidates: layout.prefillCandidates(blockSize: dash.blockSize))
    var hidden = model.language.model(embeddings: embeddings, step: prefill, caches: caches)
    var logits = model.language.lmHead(hidden[0..., (hidden.dim(1) - 1)..., 0...]).asType(.float32).reshaped(-1)
    eval([logits] + caches.flatMap(\.arrays))
    if let layers = ProcessInfo.processInfo.environment["ORVLET_OCR_LAYERS"] {
      var dump = NativeOCRTextModel.debugLayers
      dump["logits"] = logits
      dump["embeddings"] = embeddings.asType(.float32)
      dump["ids"] = MLXArray(ids.map { Int32($0) })
      try? save(arrays: dump, url: URL(fileURLWithPath: layers))
    }
    let prefillSeconds = Date().timeIntervalSince(prefillStart)
    trace("prefill done")

    var pageGuard = NativeOCRPageGuard(
      expectedPages: pages.count, pageToken: dash.pageTokenId, endToken: config.eosTokenId, maximumPageTokens: options.maximumPageTokens)
    var endMask = [Float](repeating: 0, count: config.vocabSize)
    endMask[config.eosTokenId] = -Float.infinity
    let forbidEnd = MLXArray(endMask)
    let window = options.ngramWindow > 0 ? options.ngramWindow : (pages.count > 1 ? 1024 : 128)
    var pageCursor = NativeOCRPageCursor(layout: layout, config: dash)
    let decodeStart = Date()
    var generated = [Int]()
    var ended = false
    var sequencePosition = ids.count
    while generated.count < maxTokens {
      let token: Int
      switch pageGuard.rule {
      case .force(let forced): token = forced
      case let rule:
        var scores = logits
        if rule == .forbidEnd { scores = scores + forbidEnd }
        let banned = NativeOCRRepeatRule.banned(generated, size: options.noRepeatNgram, window: window, allowed: [])
        if !banned.isEmpty {
          var mask = [Float](repeating: 0, count: config.vocabSize)
          for id in banned where id >= 0 && id < mask.count { mask[id] = -Float.infinity }
          scores = scores + MLXArray(mask)
        }
        token = argMax(scores, axis: -1).item(Int.self)
      }
      if token == config.eosTokenId { ended = true; break }
      generated.append(token)
      pageGuard.accept(token)
      if generated.count >= maxTokens { break }
      let coordinates = pageCursor.advance(token: token)
      let stepTables = rotary.tables(offsets: [coordinates.offset], buckets: [coordinates.bucket])
      let blocks = (sequencePosition + dash.blockSize) / dash.blockSize
      let step = NativeOCRDashStep(
        cos: stepTables.cos, sin: stepTables.sin, position: sequencePosition,
        candidates: pageCursor.candidates(blocks: blocks).map { MLXArray($0) })
      hidden = model.language.model(embeddings: embed(MLXArray([Int32(token)]).reshaped(1, 1)), step: step, caches: caches)
      logits = model.language.lmHead(hidden[0..., (hidden.dim(1) - 1)..., 0...]).asType(.float32).reshaped(-1)
      eval([logits] + caches.flatMap(\.arrays))
      sequencePosition += 1
    }
    let decodeSeconds = Date().timeIntervalSince(decodeStart)
    let raw = tokenizer.decode(generated)
    let pageTexts = NativeOCRMarkdown.pages(raw)
    return NativeOCRPageResult(
      text: pageTexts.joined(separator: "\n\n"), rawText: raw, pageTexts: pageTexts, generatedIds: generated, promptTokens: ids.count,
      imageTokens: imageTokens, generatedTokens: generated.count, cropGrid: plans[0].cropGrid, pages: pages.count,
      attention: "dash", loadSeconds: loadSeconds, prefillSeconds: prefillSeconds, decodeSeconds: decodeSeconds,
      stoppedOnEndOfSequence: ended)
  }
}
