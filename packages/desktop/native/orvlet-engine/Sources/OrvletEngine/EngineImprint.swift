// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2019 (imprint): a local API client can ask how many tokens of a given chat would resume from
/// the kept RAM prompt state or from the cold disk tier, ask the engine to preload that disk state
/// before sending the turn, or delete the stored states — and every one of the three is refused with
/// `disk_retention_off` while disk retention is off
/// (`specs/orvlet-engine-cache-and-reasoning.md`, "Imprint (row 2019)").
enum EngineImprint {
  /// The refusal itself, identical on all three routes so a client can handle one code.
  static func retentionOff() -> EngineAPIFailure {
    EngineAPIFailure(status: 409, code: "disk_retention_off",
      message: "Disk prompt retention is off in this engine, so the imprint API refuses: there is no disk prompt state to query, preload or delete.")
  }

  /// How many tokens of `prompt` a kept state of `tokens` (on the schedule its boundary recorded)
  /// would give back to the next request. The same rule the reuse store rewinds by
  /// (`NativePromptReuse.rewind`): a full match returns everything; a partial one only across the
  /// chunk edges both schedules share, so the number never promises tokens the model would re-read
  /// anyway.
  static func resumeTokens(of tokens: [Int], schedule: NativePromptSchedule?, prompt: [Int],
    current: NativePromptSchedule?) -> Int {
    guard !tokens.isEmpty, !prompt.isEmpty else { return 0 }
    if tokens == prompt { return prompt.count }
    guard let previous = schedule, let current, current.tokens == prompt.count,
      previous.tokens == tokens.count else { return 0 }
    var common = 0
    let limit = min(tokens.count, prompt.count - 1)
    while common < limit, tokens[common] == prompt[common] { common += 1 }
    guard common > 0 else { return 0 }
    return previous.sharedPrefix(with: current, maximum: common)
  }

  /// What the cold tier holds for one chat and identity: no snapshot, a snapshot whose tokens share
  /// no reusable prefix with the chat (present but resuming nothing), or the resume it would give.
  enum DiskState: Sendable, Equatable {
    case absent
    case mismatch
    case resume(Int)
  }

  /// `GET`-shaped facts of one chat, read without serving it (`POST /orvlet/cache/imprint`).
  struct Query: Sendable {
    /// The resolved catalog model the client asked for (the engine fills in its identity first).
    var model: String
    let partition: String
    let promptTokens: Int
    /// Tokens the next request of this chat would reuse from the kept RAM cache (0 = no usable RAM state).
    let ramResumeTokens: Int
    let ramStatus: String
    /// Tokens a preload would make reusable from the cold tier (0 = no usable disk state).
    let diskResumeTokens: Int
    /// `available` (a snapshot this request would restore), `mismatch` (one exists but resumes
    /// nothing of this chat), `absent` (none) or `inactive` (the cold tier is waiting for its
    /// sealing key).
    let diskStatus: String

    var json: [String: Any] {
      ["object": "orvlet.imprint", "model": model, "partition": partition, "prompt_tokens": promptTokens,
       "ram_resume_tokens": ramResumeTokens, "ram_status": ramStatus,
       "disk_resume_tokens": diskResumeTokens, "disk_status": diskStatus]
    }
  }

  /// What `POST /orvlet/cache/imprint/preload` did for one chat.
  struct Preload: Sendable {
    /// The resolved catalog model the client asked for (the engine fills in its identity first).
    var model: String
    let partition: String
    let promptTokens: Int
    /// `loaded` (the snapshot is now the kept RAM cache), `already_resident` (RAM already covers this
    /// chat fully) or `no_snapshot` (the cold tier holds nothing usable for it).
    let result: String
    /// Tokens the kept RAM cache holds now.
    let keptTokens: Int
    /// What an immediate query would answer for RAM after this preload.
    let ramResumeTokens: Int

    var json: [String: Any] {
      ["object": "orvlet.imprint_preload", "model": model, "partition": partition,
       "prompt_tokens": promptTokens, "result": result, "kept_tokens": keptTokens,
       "ram_resume_tokens": ramResumeTokens]
    }
  }

  /// What `POST /orvlet/cache/imprint/delete` dropped for one chat's partition.
  struct Delete: Sendable {
    let partition: String
    let ramEntriesDropped: Int
    let ramTokensDropped: Int
    let diskFilesRemoved: Int

    var json: [String: Any] {
      ["object": "orvlet.imprint_delete", "partition": partition,
       "ram_entries_dropped": ramEntriesDropped, "ram_tokens_dropped": ramTokensDropped,
       "disk_files_removed": diskFilesRemoved]
    }
  }
}
