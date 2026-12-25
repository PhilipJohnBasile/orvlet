// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// A model's license as its model card states it, and whether Orvlet asks the user to accept it
/// before a download (specs/orvlet-engine.md, "Model library, Browse and Downloads").
///
/// Only the source's own metadata is used. Nothing here decides what a license permits; it only
/// sorts identifiers and names into groups that need the user's attention or not.
struct HubLicense: Codable, Sendable, Equatable {
  /// The card's license identifier (`apache-2.0`, `llama3.1`, `other`), lowercased; nil when none.
  let id: String?
  /// `license_name` for custom licenses.
  let name: String?
  /// `license_link` when the card gives one (an https URL).
  let link: String?
  /// `permissive`, `copyleft`, `non-commercial`, `restrictive` or `unknown`.
  let category: String
  /// Whether a download needs the user to accept this license first.
  let requiresAcceptance: Bool
  /// One English sentence for the UI.
  let summary: String

  /// The identifier a download's `acceptLicense` must repeat: the id, or `none` when none is stated.
  var acceptanceKey: String { id ?? "none" }

  static let permissive: Set<String> = [
    "apache-2.0", "mit", "bsd", "bsd-2-clause", "bsd-3-clause", "bsd-3-clause-clear", "isc", "zlib",
    "cc0-1.0", "cc-by-2.0", "cc-by-2.5", "cc-by-3.0", "cc-by-4.0", "unlicense", "wtfpl", "postgresql",
    "bsl-1.0", "afl-3.0", "ecl-2.0", "artistic-2.0", "pddl", "odc-by", "ms-pl", "ncsa",
    "cdla-permissive-1.0", "cdla-permissive-2.0",
  ]
  static let copyleft: Set<String> = [
    "gpl", "gpl-2.0", "gpl-3.0", "lgpl", "lgpl-2.1", "lgpl-3.0", "lgpl-lr", "agpl-3.0", "mpl-2.0",
    "epl-1.0", "epl-2.0", "eupl-1.1", "eupl-1.2", "osl-3.0", "cc-by-sa-3.0", "cc-by-sa-4.0", "odbl",
    "cdla-sharing-1.0", "gfdl",
  ]

  static func classify(id rawID: String?, name rawName: String? = nil, link rawLink: String? = nil) -> HubLicense {
    var id = clean(rawID)?.lowercased()
    var name = clean(rawName)
    var link = clean(rawLink).flatMap { value -> String? in
      guard let url = URL(string: value), url.scheme == "https" else { return nil }
      return url.absoluteString
    }
    if id == "tencent-hy-license" || (id == "other" && name?.lowercased() == "tencent-hy-license") || name?.lowercased() == "tencent-hy-license" {
      id = "tencent-hy-license"
      name = "Tencent Hy License"
      if link == nil {
        link = "https://huggingface.co/tencent/Hy4-flash"
      }
    }
    let label = [id, name?.lowercased()].compactMap { $0 }.joined(separator: " ")
    let category: String
    if id == nil && name == nil {
      category = "unknown"
    } else if label.contains("-nc") || label.contains("noncommercial") || label.contains("non-commercial")
      || label.contains("research") {
      category = "non-commercial"
    } else if let id, permissive.contains(id) {
      category = "permissive"
    } else if let id, copyleft.contains(id) {
      category = "copyleft"
    } else {
      // Llama, Gemma, OpenRAIL-M, DeepSeek, `other` and every custom license: terms the user reads.
      category = "restrictive"
    }
    let shown = name ?? id ?? "No license"
    let summary: String
    switch category {
    case "permissive": summary = "\(shown) is a permissive open license."
    case "copyleft": summary = "\(shown) is an open license that requires sharing changes under the same terms."
    case "non-commercial": summary = "\(shown) restricts use, for example to non-commercial or research use. Read it before you download."
    case "unknown": summary = "The model card states no license, so you may not have the right to use this model."
    default: summary = "\(shown) has its own terms, such as use restrictions or an acceptable-use policy. Read it before you download."
    }
    return HubLicense(id: id, name: name, link: link, category: category,
      requiresAcceptance: ["non-commercial", "restrictive", "unknown"].contains(category), summary: summary)
  }

  /// The license of a Hugging Face listing or details item (`cardData`, else a `license:` tag).
  static func fromHub(_ item: [String: Any]) -> HubLicense {
    let card = item["cardData"] as? [String: Any] ?? [:]
    var id = stringValue(card["license"])
    if id == nil {
      id = (item["tags"] as? [String])?.first { $0.hasPrefix("license:") }.map { String($0.dropFirst("license:".count)) }
    }
    return classify(id: id, name: stringValue(card["license_name"]), link: stringValue(card["license_link"]))
  }

  /// ModelScope's API reports a display name such as "Apache License 2.0" instead of the Hub's
  /// SPDX-style id. Map only names whose meaning is explicit; unknown names stay restrictive.
  static func fromModelScope(_ item: [String: Any]) -> HubLicense {
    let raw = stringValue(item["license"] ?? item["License"])
    let name = stringValue(item["license_name"] ?? item["licenseName"])
    let key = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let mapped: String?
    switch key {
    case "apache license 2.0", "apache-2.0": mapped = "apache-2.0"
    case "mit license", "mit": mapped = "mit"
    case "bsd 2-clause license", "bsd-2-clause": mapped = "bsd-2-clause"
    case "bsd 3-clause license", "bsd-3-clause": mapped = "bsd-3-clause"
    case "cc by 4.0", "cc-by-4.0": mapped = "cc-by-4.0"
    case "cc by-sa 4.0", "cc-by-sa-4.0": mapped = "cc-by-sa-4.0"
    case "gpl-3.0": mapped = "gpl-3.0"
    case "lgpl-3.0": mapped = "lgpl-3.0"
    default: mapped = nil
    }
    let link = stringValue(item["license_link"] ?? item["licenseLink"])
    return classify(id: mapped ?? raw, name: name ?? (mapped == nil ? raw : nil), link: link)
  }

  /// The license in a model card's YAML front matter (`README.md`), read without a YAML parser: only
  /// the top-level `license`, `license_name` and `license_link` scalar keys are used.
  static func fromModelCard(_ text: String) -> HubLicense? {
    guard let front = frontMatter(text) else { return nil }
    var values: [String: String] = [:]
    for line in front.split(separator: "\n", omittingEmptySubsequences: true) {
      guard !line.hasPrefix(" "), !line.hasPrefix("\t"), let colon = line.firstIndex(of: ":") else { continue }
      let key = line[..<colon].trimmingCharacters(in: .whitespaces)
      guard ["license", "license_name", "license_link"].contains(key) else { continue }
      var value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      if value.count >= 2, let first = value.first, first == value.last, first == "\"" || first == "'" {
        value = String(value.dropFirst().dropLast())
      }
      if !value.isEmpty { values[key] = value }
    }
    guard !values.isEmpty else { return nil }
    return classify(id: values["license"], name: values["license_name"], link: values["license_link"])
  }

  /// The text between a leading `---` line and the next `---` line.
  static func frontMatter(_ text: String) -> String? {
    let normalized = text.replacingOccurrences(of: "\r\n", with: "\n")
    guard normalized.hasPrefix("---\n") else { return nil }
    let rest = normalized.dropFirst(4)
    guard let end = rest.range(of: "\n---") else { return nil }
    return String(rest[..<end.lowerBound])
  }

  /// A model card without its front matter, for the preview.
  static func cardBody(_ text: String) -> String {
    let normalized = text.replacingOccurrences(of: "\r\n", with: "\n")
    guard let front = frontMatter(normalized) else { return normalized }
    let skip = 4 + front.count + 4
    return String(normalized.dropFirst(skip)).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func stringValue(_ value: Any?) -> String? {
    if let text = value as? String { return text }
    if let list = value as? [String] { return list.first }
    return nil
  }

  private static func clean(_ value: String?) -> String? {
    guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty,
      trimmed.utf8.count <= 256 else { return nil }
    return trimmed
  }
}
