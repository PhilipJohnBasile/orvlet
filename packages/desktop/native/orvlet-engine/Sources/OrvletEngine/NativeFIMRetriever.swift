// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import COrvletFIMRetriever
import Foundation

/// Tokenizer dialect for Tier 1 inline FIM retrieval (`specs/tier1-fim-rust-retrieval.md`).
public enum NativeFIMTokenizerDialect: String, Codable, Sendable, Equatable {
  /// Wisp-2.0 / Qwen3 vocabulary (`248,320` tokens; first special ID `248,044`).
  case qwen3Wisp20 = "qwen3_wisp_2_0"
  /// Track B Wisp-2.1 (`Wisp-2.1-1.5B-Pro` / `Wisp-2.1-0.5B-Fast`) / Qwen2.5-Coder (`151,936` tokens; first special ID `151,643`).
  case qwen25Coder = "qwen25_coder"

  public var vocabSize: Int {
    switch self {
    case .qwen3Wisp20: 248_320
    case .qwen25Coder: 151_936
    }
  }

  public var firstSpecialID: Int {
    switch self {
    case .qwen3Wisp20: 248_044
    case .qwen25Coder: 151_643
    }
  }

  public var fimPrefixID: Int {
    switch self {
    case .qwen3Wisp20: 248_060
    case .qwen25Coder: 151_659
    }
  }

  public var fimMiddleID: Int {
    switch self {
    case .qwen3Wisp20: 248_061
    case .qwen25Coder: 151_660
    }
  }

  public var fimSuffixID: Int {
    switch self {
    case .qwen3Wisp20: 248_062
    case .qwen25Coder: 151_661
    }
  }

  public var repoNameID: Int {
    switch self {
    case .qwen3Wisp20: 248_064
    case .qwen25Coder: 151_663
    }
  }

  public var fileSepID: Int {
    switch self {
    case .qwen3Wisp20: 248_065
    case .qwen25Coder: 151_664
    }
  }

  /// Select the matching FIM dialect from checkpoint `vocab_size` or model identifier.
  public static func infer(vocabSize: Int? = nil, modelID: String? = nil) -> NativeFIMTokenizerDialect {
    if let vocabSize {
      if vocabSize == 151_936 { return .qwen25Coder }
      if vocabSize == 248_320 { return .qwen3Wisp20 }
    }
    if let lower = modelID?.lowercased() {
      if lower.contains("wisp-2.1") || lower.contains("wisp_2_1") || lower.contains("qwen2.5-coder")
        || lower.contains("qwen25-coder") || lower.contains("qwen2_5_coder")
      {
        return .qwen25Coder
      }
    }
    return .qwen3Wisp20
  }
}

/// Pure-CPU in-process bridge to the statically linked Rust `orvlet-fim-retriever` crate.
/// Zero GPU/MLX imports and zero MCP hops on the inline FIM hot path.
public enum NativeFIMRetriever {
  public enum RenderMode: String, Codable, Sendable, Equatable {
    case signatureTruncate = "signature_truncate"
    case astCalleeExcerpts = "ast_callee_excerpts"
  }

  public struct Options: Codable, Sendable, Equatable {
    public var anchorStable: Bool
    public var renderMode: RenderMode
    public var maxSiblings: Int
    public var maxSiblingTokens: Int
    public var maxPromptTokens: Int
    public var deadlineMs: Double
    public var repoName: String
    public var useDeterministicTokenizer: Bool
    public var tokenizerDialect: NativeFIMTokenizerDialect

    public init(
      anchorStable: Bool = true,
      renderMode: RenderMode = .signatureTruncate,
      maxSiblings: Int = 3,
      maxSiblingTokens: Int = 384,
      maxPromptTokens: Int = 1792,
      deadlineMs: Double = 500.0,
      repoName: String = "",
      useDeterministicTokenizer: Bool = false,
      tokenizerDialect: NativeFIMTokenizerDialect = .qwen3Wisp20
    ) {
      self.anchorStable = anchorStable
      self.renderMode = renderMode
      self.maxSiblings = maxSiblings
      self.maxSiblingTokens = maxSiblingTokens
      self.maxPromptTokens = maxPromptTokens
      self.deadlineMs = deadlineMs
      self.repoName = repoName
      self.useDeterministicTokenizer = useDeterministicTokenizer
      self.tokenizerDialect = tokenizerDialect
    }

    enum CodingKeys: String, CodingKey {
      case anchorStable = "anchor_stable"
      case renderMode = "render_mode"
      case maxSiblings = "max_siblings"
      case maxSiblingTokens = "max_sibling_tokens"
      case maxPromptTokens = "max_prompt_tokens"
      case deadlineMs = "deadline_ms"
      case repoName = "repo_name"
      case useDeterministicTokenizer = "use_deterministic_tokenizer"
      case tokenizerDialect = "tokenizer_dialect"
    }
  }

  public struct Request: Codable, Sendable, Equatable {
    public var repoFiles: [String: String]
    public var targetPath: String
    public var prefix: String
    public var suffix: String
    public var options: Options

    public init(
      repoFiles: [String: String],
      targetPath: String,
      prefix: String,
      suffix: String,
      options: Options = Options()
    ) {
      self.repoFiles = repoFiles
      self.targetPath = targetPath
      self.prefix = prefix
      self.suffix = suffix
      self.options = options
    }

    enum CodingKeys: String, CodingKey {
      case repoFiles = "repo_files"
      case targetPath = "target_path"
      case prefix
      case suffix
      case options
    }
  }

  public struct Sibling: Sendable, Equatable {
    public let path: String
    public let content: String
  }

  public struct Response: Codable, Sendable, Equatable {
    public let status: String
    public let siblings: [[String]]
    public let rankedPathsAll: [String]
    public let scoresByPath: [String: Double]
    public let coldBuildMs: Double
    public let lookupMs: Double
    public let anchorStable: Bool
    public let renderMode: String
    public let tokenizerDialect: String
    public let fallbackFiles: [String]
    public let skippedFiles: [String: String]
    public let reason: String
    public let packedRepoContext: String
    public let headerTokenIDs: [Int]?

    public var siblingPairs: [Sibling] {
      siblings.compactMap { pair in
        guard pair.count == 2 else { return nil }
        return Sibling(path: pair[0], content: pair[1])
      }
    }

    enum CodingKeys: String, CodingKey {
      case status
      case siblings
      case rankedPathsAll = "ranked_paths_all"
      case scoresByPath = "scores_by_path"
      case coldBuildMs = "cold_build_ms"
      case lookupMs = "lookup_ms"
      case anchorStable = "anchor_stable"
      case renderMode = "render_mode"
      case tokenizerDialect = "tokenizer_dialect"
      case fallbackFiles = "fallback_files"
      case skippedFiles = "skipped_files"
      case reason
      case packedRepoContext = "packed_repo_context"
      case headerTokenIDs = "header_token_ids"
    }
  }

  public enum Failure: Error, LocalizedError, Equatable {
    case encodingFailed(String)
    case ffiError(String)
    case decodingFailed(String)
    case sentinelForgery(String)
    case budgetOverflow(String)

    public var errorDescription: String? {
      switch self {
      case .encodingFailed(let msg), .ffiError(let msg), .decodingFailed(let msg),
        .sentinelForgery(let msg), .budgetOverflow(let msg):
        msg
      }
    }
  }

  public struct AssembledTokenPrompt: Sendable, Equatable {
    public let inputIDs: [Int]
    public let anchor0Offset: Int
    public let controlPositions: [Int]
    public let droppedSiblings: Bool
    public let truncated: Bool
    public let retrieval: Response
  }

  private struct FFIErrorEnvelope: Decodable {
    let error: String
  }

  private static let sentinelRegex: NSRegularExpression = {
    let pattern =
      "<｜|<\\|[a-zA-Z0-9_]+\\||</?think>|</?tool_call>|</?tool_response>|" +
      "<(?:fim_prefix|fim_middle|fim_suffix|fim_pad|filename|reponame|file_sep|" +
      "empty_output|user|assistant|system|thought|tool_call|tool_response)>"
    return try! NSRegularExpression(pattern: pattern, options: [.caseInsensitive])
  }()

  /// Strip NUL bytes and neutralize all Qwen/Wisp/Mellum/think/tool_call control sentinels
  /// (mirroring Rust `neutralize_retrieved_text`) before inserting untrusted text into a FIM prompt.
  public static func neutralizeUserText(_ text: String) -> String {
    guard !text.isEmpty else { return "" }
    var cleaned = text.replacingOccurrences(of: "\0", with: "")
    let fullRange = NSRange(cleaned.startIndex..<cleaned.endIndex, in: cleaned)
    let matches = sentinelRegex.matches(in: cleaned, options: [], range: fullRange)
    if !matches.isEmpty {
      var out = ""
      var cursor = cleaned.startIndex
      for match in matches {
        guard let range = Range(match.range, in: cleaned) else { continue }
        out.append(contentsOf: cleaned[cursor..<range.lowerBound])
        let token = cleaned[range]
        out.append("< ")
        out.append(contentsOf: token.dropFirst())
        cursor = range.upperBound
      }
      out.append(contentsOf: cleaned[cursor..<cleaned.endIndex])
      cleaned = out
    }
    return cleaned
  }

  /// Invoke the in-process Rust `orvlet_fim_retrieve_json` C ABI.
  public static func retrieve(_ request: Request) throws -> Response {
    try decodeResponse(request) { orvlet_fim_retrieve_json($0) }
  }

  /// Scoped to one workspace and active target. The Rust handle serializes edits and queries.
  public final class Index: @unchecked Sendable {
    private let handle: OpaquePointer

    public init(targetPath: String, visiblePrefix: String = "") throws {
      guard !targetPath.utf8.contains(0), let ptr = targetPath.withCString({ target in
        visiblePrefix.withCString { orvlet_fim_index_new(target, $0) }
      }) else {
        throw Failure.ffiError("The index needs a canonical relative target path.")
      }
      handle = ptr
    }

    deinit { orvlet_fim_index_free(handle) }

    /// Null values remove deleted files. The Rust index applies the whole batch atomically.
    public func update(_ changes: [String: String?]) throws {
      let json = try JSONEncoder().encode(changes)
      guard String(decoding: json, as: UTF8.self).withCString({ orvlet_fim_index_update(handle, $0) }) else {
        throw Failure.ffiError("Invalid FIM index update.")
      }
    }

    public func retrieve(prefix: String, suffix: String, options: Options = Options()) throws -> Response {
      struct Query: Encodable { let prefix: String; let suffix: String; let options: Options }
      return try decodeResponse(Query(prefix: prefix, suffix: suffix, options: options)) {
        orvlet_fim_index_query(handle, $0)
      }
    }
  }

  private static func decodeResponse(_ request: some Encodable,
    invoke: (UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>?) throws -> Response {
    let payloadData: Data
    do {
      payloadData = try JSONEncoder().encode(request)
    } catch {
      throw Failure.encodingFailed("Failed to encode FIM retrieval request: \(error)")
    }
    guard let payloadString = String(data: payloadData, encoding: .utf8) else {
      throw Failure.encodingFailed("FIM retrieval JSON payload was not valid UTF-8.")
    }
    let rawJSON: String = try payloadString.withCString { cReq in
      guard let cResp = invoke(cReq) else {
        throw Failure.ffiError("FIM retrieval returned a null pointer.")
      }
      defer { orvlet_fim_string_free(cResp) }
      return String(cString: cResp)
    }
    let respData = Data(rawJSON.utf8)
    if let errEnvelope = try? JSONDecoder().decode(FFIErrorEnvelope.self, from: respData) {
      throw Failure.ffiError(errEnvelope.error)
    }
    do {
      return try JSONDecoder().decode(Response.self, from: respData)
    } catch {
      throw Failure.decodingFailed("Failed to decode FIM retrieval response: \(error)")
    }
  }

  /// Assemble a complete Qwen/Wisp repo-context + FIM prompt string (PSM or warm-cache SPM)
  /// using the Anchor-0 stable packed repository context returned by `retrieve`.
  /// Neutralizes raw cursor `prefix` and `suffix` before template interpolation.
  /// - PSM: `{repoHeader}<|fim_prefix|>{cleanPrefix}<|fim_suffix|>{cleanSuffix}<|fim_middle|>`
  /// - Warm-cache SPM (Wisp-2.1 / Qwen): `{repoHeader}<|fim_prefix|><|fim_suffix|>{cleanSuffix}<|fim_middle|>{cleanPrefix}`
  public static func assembleQwenFIMPrompt(
    repoName: String,
    targetPath: String,
    prefix: String,
    suffix: String,
    repoFiles: [String: String],
    dialect: NativeFIMTokenizerDialect = .qwen3Wisp20,
    anchorStable: Bool = true,
    renderMode: RenderMode = .signatureTruncate,
    spm: Bool = false
  ) throws -> (prompt: String, retrieval: Response) {
    let response = try retrieve(
      Request(
        repoFiles: repoFiles,
        targetPath: targetPath,
        prefix: prefix,
        suffix: suffix,
        options: Options(
          anchorStable: anchorStable,
          renderMode: renderMode,
          repoName: repoName,
          tokenizerDialect: dialect
        )
      )
    )
    let repoHeader = response.packedRepoContext
    let cleanPrefix = neutralizeUserText(prefix)
    let cleanSuffix = neutralizeUserText(suffix)
    let fimBody = spm
      ? "<|fim_prefix|><|fim_suffix|>\(cleanSuffix)<|fim_middle|>\(cleanPrefix)"
      : "<|fim_prefix|>\(cleanPrefix)<|fim_suffix|>\(cleanSuffix)<|fim_middle|>"
    return (repoHeader + fimBody, response)
  }

  /// Assemble exact token IDs matching `ORVLET_WISP21_INTEGRATION.md` and `competitor_prompt_adapters.py`:
  /// neutralizes every payload span, encodes without special tokens, rejects any payload token ID
  /// outside `0..<dialect.firstSpecialID`, pins `anchor0Offset` immediately before the first FIM marker,
  /// enforces `maxPromptTokens`, and appends either PSM (`[pre] E(prefix) [suf] E(suffix) [mid]`) or
  /// warm-cache SPM (`[pre, suf] E(suffix) [mid] E(prefix)`).
  public static func assembleQwenFIMTokenIDs(
    repoName: String,
    targetPath: String,
    prefix: String,
    suffix: String,
    repoFiles: [String: String],
    dialect: NativeFIMTokenizerDialect = .qwen25Coder,
    anchorStable: Bool = true,
    renderMode: RenderMode = .astCalleeExcerpts,
    spm: Bool = true,
    maxSiblingTokens: Int = 384,
    maxPromptTokens: Int = 1792,
    encodePayload: (String) -> [Int]
  ) throws -> AssembledTokenPrompt {
    let response = try retrieve(
      Request(
        repoFiles: repoFiles,
        targetPath: targetPath,
        prefix: prefix,
        suffix: suffix,
        options: Options(
          anchorStable: anchorStable,
          renderMode: renderMode,
          maxSiblingTokens: maxSiblingTokens,
          maxPromptTokens: maxPromptTokens,
          repoName: repoName,
          tokenizerDialect: dialect
        )
      )
    )
    guard response.status == "ok" || response.status == "empty_pool" else {
      throw Failure.ffiError("FIM retrieval did not succeed (status=\(response.status), reason=\(response.reason)).")
    }
    guard response.tokenizerDialect == dialect.rawValue else {
      throw Failure.ffiError("FIM retrieval dialect mismatch: expected \(dialect.rawValue), got \(response.tokenizerDialect).")
    }

    let packed = try assembleRankedTokenIDs(
      repoName: repoName, targetPath: targetPath, siblings: response.siblingPairs,
      prefix: prefix, suffix: suffix, dialect: dialect, spm: spm,
      maxSiblingTokens: maxSiblingTokens, maxPromptTokens: maxPromptTokens, encodePayload: encodePayload)
    return AssembledTokenPrompt(inputIDs: packed.ids, anchor0Offset: packed.anchor,
      controlPositions: packed.controls, droppedSiblings: packed.dropped, truncated: packed.truncated,
      retrieval: response)
  }

  static func assembleRankedTokenIDs(
    repoName: String, targetPath: String, siblings: [Sibling], prefix: String, suffix: String,
    dialect: NativeFIMTokenizerDialect, spm: Bool, maxSiblingTokens: Int = 384, maxPromptTokens: Int,
    encodePayload: (String) -> [Int]
  ) throws -> (ids: [Int], anchor: Int, controls: [Int], dropped: Bool, truncated: Bool) {
    let firstSpecial = dialect.firstSpecialID
    func encodeClean(_ raw: String, label: String) throws -> [Int] {
      let cleaned = neutralizeUserText(raw)
      let ids = encodePayload(cleaned)
      for tid in ids {
        if tid < 0 || tid >= firstSpecial {
          throw Failure.sentinelForgery(
            "Payload '\(label)' emitted reserved or out-of-range token ID \(tid) (limit < \(firstSpecial) for \(dialect.rawValue))."
          )
        }
      }
      return ids
    }

    func buildHeader(includeSiblings: Bool) throws -> (ids: [Int], ctrl: [Int]) {
      var ids: [Int] = []
      var ctrl: [Int] = []
      let cleanRepo = neutralizeUserText(repoName)
      if !cleanRepo.isEmpty {
        ctrl.append(ids.count)
        ids.append(dialect.repoNameID)
        ids.append(contentsOf: try encodeClean("\(cleanRepo)\n", label: "repo_name"))
      }
      if includeSiblings {
        for sib in siblings {
          ctrl.append(ids.count)
          ids.append(dialect.fileSepID)
          ids.append(contentsOf: try encodeClean("\(sib.path)\n", label: "sibling_path"))
          let bodyStr = sib.content.hasSuffix("\n") ? sib.content : "\(sib.content)\n"
          let bodyIDs = try encodeClean(bodyStr, label: "sibling_body")
          ids.append(contentsOf: bodyIDs.prefix(maxSiblingTokens))
        }
      }
      let cleanTarget = neutralizeUserText(targetPath)
      if !cleanTarget.isEmpty {
        ctrl.append(ids.count)
        ids.append(dialect.fileSepID)
        ids.append(contentsOf: try encodeClean("\(cleanTarget)\n", label: "target_path"))
      }
      return (ids, ctrl)
    }

    var preIDs = try encodeClean(prefix, label: "prefix")
    var sufIDs = try encodeClean(suffix, label: "suffix")

    var header = try buildHeader(includeSiblings: true)
    var droppedSiblings = false
    var budget = maxPromptTokens - header.ids.count - 4
    if budget < 64 {
      droppedSiblings = true
      header = try buildHeader(includeSiblings: false)
      budget = maxPromptTokens - header.ids.count - 4
      if budget < 0 {
        header = ([], [])
        budget = maxPromptTokens - 4
      }
    }
    guard budget >= 0 else {
      throw Failure.budgetOverflow("maxPromptTokens (\(maxPromptTokens)) cannot fit FIM structural markers.")
    }

    var truncated = false
    if preIDs.count + sufIDs.count > budget {
      truncated = true
      let sufCap = sufIDs.isEmpty ? 0 : min(sufIDs.count, max(min(64, budget), Int(Double(budget) * 0.35)))
      let preCap = max(0, budget - sufCap)
      if preIDs.count > preCap { preIDs = Array(preIDs.suffix(preCap)) }
      if sufIDs.count > sufCap { sufIDs = Array(sufIDs.prefix(sufCap)) }
    }

    let anchor0Offset = header.ids.count
    var inputIDs = header.ids
    var controlPositions = header.ctrl

    if spm {
      // Warm-cache Qwen / Wisp-2.1 SPM: [fim_prefix, fim_suffix] E(suffix) [fim_middle] E(prefix)
      controlPositions.append(inputIDs.count)
      inputIDs.append(dialect.fimPrefixID)
      controlPositions.append(inputIDs.count)
      inputIDs.append(dialect.fimSuffixID)
      inputIDs.append(contentsOf: sufIDs)
      controlPositions.append(inputIDs.count)
      inputIDs.append(dialect.fimMiddleID)
      inputIDs.append(contentsOf: preIDs)
    } else {
      // Native Qwen / Wisp-2.1 PSM: [fim_prefix] E(prefix) [fim_suffix] E(suffix) [fim_middle]
      controlPositions.append(inputIDs.count)
      inputIDs.append(dialect.fimPrefixID)
      inputIDs.append(contentsOf: preIDs)
      controlPositions.append(inputIDs.count)
      inputIDs.append(dialect.fimSuffixID)
      inputIDs.append(contentsOf: sufIDs)
      controlPositions.append(inputIDs.count)
      inputIDs.append(dialect.fimMiddleID)
    }

    let ctrlSet = Set(controlPositions)
    for (idx, tid) in inputIDs.enumerated() {
      if tid < 0 || tid >= dialect.vocabSize {
        throw Failure.sentinelForgery("Token ID \(tid) at index \(idx) exceeds vocabSize \(dialect.vocabSize).")
      }
      if tid >= firstSpecial && !ctrlSet.contains(idx) {
        throw Failure.sentinelForgery("Reserved token ID \(tid) appeared at non-template position \(idx).")
      }
    }
    if inputIDs.count > maxPromptTokens {
      throw Failure.budgetOverflow("Assembled prompt length \(inputIDs.count) exceeds maxPromptTokens \(maxPromptTokens).")
    }

    return (inputIDs, anchor0Offset, controlPositions, droppedSiblings, truncated)
  }
}
