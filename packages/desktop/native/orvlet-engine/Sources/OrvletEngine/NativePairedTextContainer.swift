// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The paired text container of a vision load (specs/native-sampling-cache-qualification.md,
/// "Qualified hybrid prompt reuse", row 2978): a qualified hybrid checkpoint that carries a
/// vision tower loads through the vision loader, whose model has no prompt schedule, so it
/// keeps no prompt. The same checkpoint loaded through the language loader does. The engine
/// therefore pairs the two containers on one plain load and serves media-free chat turns
/// from the text container, under its own reuse key, so a kept entry can never cross
/// containers.
enum NativePairedTextContainer {
  /// Appended to the ordinary reuse key for entries the text container stages and takes.
  static let keySuffix = "/paired-text"

  /// The load facts the pairing decision reads. Anything that changes what the primary
  /// container computes (an adapter, a draft route, paging, compiled graphs, a GPU-layer
  /// split, steering, streamed experts) refuses pairing, because the text container would
  /// serve different weights or a different route than the load asked for. An MTP depth is
  /// allowed: the head is a separate container, and media-free MTP turns are served by the
  /// text container like plain turns, under the same paired reuse key.
  struct LoadFacts {
    var loader: NativeModelLoader
    var qualifiedHybrid: Bool
    var promptReuseEnabled: Bool
    var slots: Int
    var hasAdapter: Bool
    var hasDraft: Bool
    var paged: Bool
    var compiledGraphs: Bool
    var hasGPULayers: Bool
    var hasSteeringFile: Bool
    var streamingExperts: Bool
  }

  static func applies(_ facts: LoadFacts) -> Bool {
    facts.loader == .vision && facts.qualifiedHybrid && facts.promptReuseEnabled
      && facts.slots == 1 && !facts.hasAdapter && !facts.hasDraft
      && !facts.paged && !facts.compiledGraphs && !facts.hasGPULayers
      && !facts.hasSteeringFile && !facts.streamingExperts
  }

  /// Whether one request is served by the paired text container: an ordinary chat turn
  /// with no media part. Raw and qualification prompts stay on the vision container, the
  /// load's own route for them.
  static func serves(hasImages: Bool, hasVideo: Bool, hasAudio: Bool, raw: Bool,
    qualification: Bool) -> Bool {
    !hasImages && !hasVideo && !hasAudio && !raw && !qualification
  }

  /// Whether resident state installed after the load (an adapter, a draft or MTP head, a
  /// paged-speculation qualification) ends pairing. The paired container is dropped, never
  /// adapted in place.
  static func invalidated(hasAdapter: Bool, hasDraft: Bool, hasMTP: Bool, paged: Bool) -> Bool {
    hasAdapter || hasDraft || hasMTP || paged
  }
}
