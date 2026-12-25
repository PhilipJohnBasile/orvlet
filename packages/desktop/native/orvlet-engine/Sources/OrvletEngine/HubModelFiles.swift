// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

import Foundation

enum HubModelFiles {
  static let sentenceEncoderMetadata = ["modules.json", "sentence_bert_config.json", "config_sentence_transformers.json", "1_Pooling/config.json", "vocab.txt"]
  // Only this fixed nested metadata path is downloaded. Provider-supplied shard
  // names retain the stricter single-component rule.
  static func safeDownloadPath(_ value: String) -> Bool { safeComponent(value) || value == "1_Pooling/config.json" }
  static func immutableRevision(_ value: String?) -> String? {
    guard let value, value.count == 40, value.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { return nil }
    return value
  }
  static func safeComponent(_ value: String) -> Bool {
    !value.isEmpty && value != "." && value != ".." && value.utf8.allSatisfy {
      ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || [45,46,95].contains($0)
    }
  }
  static func validID(_ value: String) -> Bool {
    let parts = value.split(separator: "/", omittingEmptySubsequences: false)
    return parts.count == 2 && parts.allSatisfy { safeComponent(String($0)) }
  }
  static func json(_ url: URL) -> [String: Any]? {
    guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 64 * 1024 * 1024,
          let data = try? Data(contentsOf: url) else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  }
  static func nonemptyFile(_ url: URL) -> Bool {
    guard let values = try? url.resolvingSymlinksInPath().resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]) else { return false }
    return values.isRegularFile == true && (values.fileSize ?? 0) > 0
  }
  static func complete(_ url: URL) -> Bool {
    if url.pathExtension.lowercased() == "gguf" || url.lastPathComponent.hasPrefix("sha256-") {
      if let split = GGUFArtifactSet.splitName(url.lastPathComponent) {
        guard (1...256).contains(split.count), (1...split.count).contains(split.number) else { return false }
        return (1...split.count).allSatisfy { ggufMagic(url.deletingLastPathComponent().appendingPathComponent(split.filename($0))) }
      }
      return ggufMagic(url)
    }
    guard let config = json(url.appendingPathComponent("config.json")) else { return false }
    // A DFlash 2 draft package ships only config.json and weights: it uses its target's tokenizer
    // (specs/dflash2-speculation.md, "Draft slot"), so it is complete without one of its own.
    // An EAGLE-3 draft head (specs/orvlet-engine-eagle3-speculation-row-603.md) likewise reads its
    // target's tokens and ships no tokenizer.
    let hasDreamSlowBPE = NativeDreamDiffusionContract.isDreamModelType(config["model_type"] as? String)
      && nonemptyFile(url.appendingPathComponent("vocab.json"))
      && nonemptyFile(url.appendingPathComponent("merges.txt"))
      && nonemptyFile(url.appendingPathComponent("tokenizer_config.json"))
    guard nonemptyFile(url.appendingPathComponent("tokenizer.json")) || nonemptyFile(url.appendingPathComponent("tokenizer.model"))
      || hasDreamSlowBPE
      || NativeDFlashDraftConfiguration.isDFlash(config) || config["speculators_model_type"] as? String == "eagle3"
      || config["model_type"] as? String == NativeShortlistHead.modelType || NativeDSparkDraftConfiguration.isDSpark(config)
    else { return false }
    if safetensorsComplete(url) { return true }
    if FileManager.default.fileExists(atPath: url.appendingPathComponent("model.safetensors.index.json").path) { return false }
    return coreMLPackageComplete(url.appendingPathComponent("model.mlmodelc", isDirectory: true))
  }
  /// The folder's safetensors weights are all present: every file its index names, else
  /// `model.safetensors`.
  private static func safetensorsComplete(_ url: URL) -> Bool {
    let index = url.appendingPathComponent("model.safetensors.index.json")
    if FileManager.default.fileExists(atPath: index.path) {
      guard let map = json(index)?["weight_map"] as? [String: String], !map.isEmpty else { return false }
      if Set(map.values).allSatisfy({ NativeSafetensorsIndex.isSafeShardPath($0) && nonemptyFile(url.appendingPathComponent($0)) }) { return true }
      return indexIsStale(url)
    }
    if nonemptyFile(url.appendingPathComponent("model.safetensors")) { return true }
    return manifestShardsComplete(url)
  }
  /// Some published conversions ship an index that names a different shard set than the files beside it (the
  /// mlx-community and lmstudio-community Ministral-3 and Mistral-Small-3.2 4-bit uploads keep the bf16 index of 4 to 10
  /// shards beside 2 or 3 requantized ones). The loader already falls back to the `model-NNNNN-of-MMMMM.safetensors`
  /// files it finds, so the folder is complete when those names form one whole set, 1 to M, and every shard's header is
  /// readable and not truncated (row 2911). A partial download still fails: a shard of the set is missing or short.
  static func indexIsStale(_ url: URL) -> Bool {
    guard let names = try? FileManager.default.contentsOfDirectory(atPath: url.path) else { return false }
    var sets: [Int: Set<Int>] = [:]
    for name in names {
      guard name.hasPrefix("model-"), name.hasSuffix(".safetensors") else { continue }
      let parts = name.dropFirst(6).dropLast(12).split(separator: "-")
      guard parts.count == 3, parts[1] == "of", let number = Int(parts[0]), let total = Int(parts[2]), total > 0, (1...total).contains(number),
        safetensorsIsWhole(url.appendingPathComponent(name)) else { return false }
      sets[total, default: []].insert(number)
    }
    return sets.count == 1 && sets.first.map { $0.value.count == $0.key } == true
  }
  /// A safetensors file whose header parses and whose last tensor ends inside the file. Reads only the header.
  static func safetensorsIsWhole(_ file: URL) -> Bool {
    guard let handle = try? FileHandle(forReadingFrom: file) else { return false }
    defer { try? handle.close() }
    guard let prefix = try? handle.read(upToCount: 8), prefix.count == 8 else { return false }
    let length = prefix.enumerated().reduce(UInt64(0)) { $0 | (UInt64($1.element) << (8 * UInt64($1.offset))) }
    guard length > 0, length <= 64 << 20, let header = try? handle.read(upToCount: Int(length)), header.count == Int(length),
      let object = try? JSONSerialization.jsonObject(with: header) as? [String: Any],
      let size = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize else { return false }
    let end = object.values.compactMap { ($0 as? [String: Any])?["data_offsets"] as? [Int] }.compactMap(\.last).max() ?? 0
    return UInt64(size) >= 8 + length + UInt64(end)
  }
  /// The published Recursive Flint build names its shards in a sidecar manifest rather than an index
  /// (`flint-int4.json`, `checkpoint_files`; specs/orvlet-engine-flint-chat-protocol-row-2038.md, "Library
  /// discovery"). The folder is complete when every weight shard that manifest names is present and non-empty.
  private static func manifestShardsComplete(_ url: URL) -> Bool {
    manifestProblem(url) == nil
      && manifestShardNames(url).map { names in !names.isEmpty && names.allSatisfy { nonemptyFile(url.appendingPathComponent($0)) } } == true
  }
  private static func manifestShardNames(_ url: URL) -> [String]? {
    guard let files = json(url.appendingPathComponent("flint-int4.json"))?["checkpoint_files"] as? [String: Any] else { return nil }
    return files.keys.filter { $0.hasSuffix(".safetensors") }.sorted()
  }
  /// Why a Flint folder's shard set cannot be trusted, naming the file, or nil (specs/flint-manifest-shard-set.md). The
  /// manifest must name every weight shard with a plain file name (no path separator, no `..`), at most 256 of them, and
  /// the folder must hold no `model-*.safetensors` the manifest does not list. A folder without a manifest has nothing to
  /// check here.
  static func manifestProblem(_ url: URL) -> String? {
    guard let files = json(url.appendingPathComponent("flint-int4.json"))?["checkpoint_files"] as? [String: Any] else { return nil }
    for name in files.keys.sorted() where name.contains("/") || name.contains("\\") || name == ".." || name == "." || name.contains("..") {
      return "flint-int4.json names \"\(name)\", which is not a plain file name."
    }
    let shards = Set(files.keys.filter { $0.hasSuffix(".safetensors") })
    if shards.count > 256 { return "flint-int4.json names more than 256 weight shards." }
    let present = (try? FileManager.default.contentsOfDirectory(atPath: url.path)) ?? []
    for name in present.sorted() where name.hasPrefix("model-") && name.hasSuffix(".safetensors") && !shards.contains(name) {
      return "\(name) is in the model folder but not listed in flint-int4.json."
    }
    return nil
  }
  /// A folder that is not `complete` only because it has no tokenizer this engine reads, but
  /// whose config.json declares a `model_type` and whose safetensors weights are all present (for
  /// example `mlx-community/Qwen3-TTS-12Hz-0.6B-Base-bf16`, `qwen3_tts`, which ships `vocab.json`
  /// and `merges.txt`). Discovery lists it so the catalog can name a family with no native port
  /// (specs/orvlet-engine.md, "Models on this Mac"); `ModelDiscovery.assess` keeps it only then.
  static func weightsOnly(_ url: URL) -> Bool {
    guard !complete(url), let config = json(url.appendingPathComponent("config.json")),
      let family = config["model_type"] as? String, !family.isEmpty else { return false }
    return safetensorsComplete(url)
  }
  private static func coreMLPackageComplete(_ package: URL) -> Bool {
    guard let root = try? package.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
      root.isDirectory == true, root.isSymbolicLink != true,
      let files = FileManager.default.enumerator(at: package,
        includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey], options: []) else { return false }
    var entryCount = 0
    var fileCount = 0
    var totalBytes: UInt64 = 0
    for case let file as URL in files {
      entryCount += 1
      guard entryCount <= 1024 else { return false }
      guard let values = try? file.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
        values.isSymbolicLink != true else { return false }
      if values.isDirectory == true { continue }
      guard values.isRegularFile == true, let size = values.fileSize, size > 0, size <= 2 << 30 else { return false }
      fileCount += 1
      let sum = totalBytes.addingReportingOverflow(UInt64(size))
      guard !sum.overflow, sum.partialValue <= 4 << 30, fileCount <= 512 else { return false }
      totalBytes = sum.partialValue
    }
    return fileCount > 0
  }
  private static func ggufMagic(_ url: URL) -> Bool {
      guard nonemptyFile(url), let file = try? FileHandle(forReadingFrom: url) else { return false }
      defer { try? file.close() }
      return (try? file.read(upToCount: 4)) == Data("GGUF".utf8)
  }
  static func size(_ url: URL) -> Int64 {
    if let split = GGUFArtifactSet.splitName(url.lastPathComponent), (1...256).contains(split.count) {
      return (1...split.count).reduce(0) { bytes, index in
        let file = url.deletingLastPathComponent().appendingPathComponent(split.filename(index)).resolvingSymlinksInPath()
        return bytes + Int64((try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
      }
    }
    let resolved = url.resolvingSymlinksInPath()
    if let size = try? resolved.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]), size.isRegularFile == true {
      return Int64(size.fileSize ?? 0)
    }
    guard let entries = FileManager.default.enumerator(at: resolved, includingPropertiesForKeys: [.isRegularFileKey], options: [.skipsHiddenFiles]) else { return 0 }
    var seen = Set<String>()
    var bytes: Int64 = 0
    for case let entry as URL in entries {
      let target = entry.resolvingSymlinksInPath()
      guard seen.insert(target.path).inserted,
            let values = try? target.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]), values.isRegularFile == true else { continue }
      bytes += Int64(values.fileSize ?? 0)
    }
    return bytes
  }
  /// The downloaded copy of a repository named by its identifier: the app's own
  /// model store first (Hugging Face, then ModelScope), where the Hub installs,
  /// then the Hugging Face cache other tools fill. `nil` when none is complete.
  static func installedModel(_ identifier: String, storage: URL, home: URL) -> URL? {
    guard validID(identifier) else { return nil }
    let folder = identifier.replacingOccurrences(of: "/", with: "--")
    for installed in [storage.appendingPathComponent(folder), storage.appendingPathComponent("ModelScope").appendingPathComponent(folder)]
    where complete(installed) { return installed }
    return snapshot(in: home.appendingPathComponent(".cache/huggingface/hub/models--" + folder))
  }
  /// `includingWeightsOnly` also accepts a `weightsOnly` snapshot (catalog discovery only).
  static func snapshot(in model: URL, includingWeightsOnly: Bool = false) -> URL? {
    func usable(_ directory: URL) -> Bool {
      if complete(directory) { return true }
      if includingWeightsOnly, weightsOnly(directory) { return true }
      return !ggufFiles(in: directory).isEmpty
    }
    let snapshots = model.appendingPathComponent("snapshots")
    if let ref = try? String(contentsOf: model.appendingPathComponent("refs/main"), encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
       safeComponent(ref) {
      let main = snapshots.appendingPathComponent(ref)
      if usable(main) { return main }
    }
    let candidates = contents(of: snapshots)
    return candidates.sorted {
      let lhs = (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
      let rhs = (try? $1.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
      return lhs == rhs ? $0.path < $1.path : lhs > rhs
    }.first(where: usable)
  }

  static func ggufFiles(in directory: URL) -> [URL] {
    files(under: directory).filter {
      $0.pathExtension.lowercased() == "gguf" && GGUFArtifactSet.isPrimary($0) && complete($0)
    }.sorted { $0.path < $1.path }
  }

  /// The entries of a folder that may itself be a symbolic link (LM Studio links model folders
  /// from elsewhere). Listing needs the link's target; the entries keep the path they were
  /// reached by, so catalog identifiers do not change when a folder becomes a link. Hidden
  /// entries are skipped. A dangling or looping link lists nothing.
  static func contents(of directory: URL) -> [URL] {
    let target = directory.resolvingSymlinksInPath()
    let names = (try? FileManager.default.contentsOfDirectory(atPath: target.path)) ?? []
    return names.filter { !$0.hasPrefix(".") }.sorted().map { directory.appendingPathComponent($0) }
  }

  /// Every non-hidden file under a folder, following symbolic links to folders and files (LM
  /// Studio links both) exactly once per real folder, so a link loop ends instead of repeating.
  static func files(under root: URL, maximumDepth: Int = 8) -> [URL] {
    var results: [URL] = []
    var visited = Set<String>()
    func walk(_ directory: URL, depth: Int) {
      guard depth <= maximumDepth, visited.insert(directory.resolvingSymlinksInPath().path).inserted else { return }
      for entry in contents(of: directory) {
        let values = try? entry.resolvingSymlinksInPath().resourceValues(forKeys: [.isDirectoryKey])
        if values?.isDirectory == true { walk(entry, depth: depth + 1) } else { results.append(entry) }
      }
    }
    walk(root, depth: 0)
    return results
  }
}
