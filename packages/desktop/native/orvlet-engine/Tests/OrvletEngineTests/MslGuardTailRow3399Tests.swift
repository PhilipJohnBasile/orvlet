// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for the self-contained
// tail of row 3399, mirroring the shared TypeScript reference in
// `packages/shared/src/wave-a4/tensorfold-msl-guard-and-mlx-swift-sync.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct MslGuardTailRow3399Tests {
  @Test func semverFloors() {
    #expect(compatibleDependencies3399(swift: "0.33.0", lm: "3.33.0", mlx: "0.32.5"))
    #expect(compatibleDependencies3399(swift: "1.0.0", lm: "4.0.0", mlx: "1.0.0"))
    #expect(!compatibleDependencies3399(swift: "0.32.9", lm: "3.33.0", mlx: "0.32.5"))
    #expect(!compatibleDependencies3399(swift: "0.33.0-rc.1", lm: "3.33.0", mlx: "0.32.5"))
    #expect(!compatibleDependencies3399(swift: "0.33.0-01", lm: "3.33.0", mlx: "0.32.5"))
    #expect(!compatibleDependencies3399(swift: "01.0.0", lm: "3.33.0", mlx: "0.32.5"))
  }

  @Test func embeddingValidation() {
    #expect(validateEmbedding3399(modality: "text", input: "token-ids", dimension: 2, vector: [1, 0]))
    #expect(validateEmbedding3399(modality: "image", input: "pixel-values", dimension: 2, vector: [0.6, 0.8]))
    #expect(!validateEmbedding3399(modality: "text", input: "pixel-values", dimension: 2, vector: [1, 0]))
    #expect(!validateEmbedding3399(modality: "text", input: "token-ids", dimension: 3, vector: [1, 0]))
    #expect(!validateEmbedding3399(modality: "text", input: "token-ids", dimension: 2, vector: [1, 1]))
  }

  @Test func syncManifestAdmission() {
    #expect(admitSyncManifest3399(modelType: "lfm3_vl", backend: "metal",
                                   keys: ["vision_tower.x", "language_model.y"],
                                   config: .init(visionWidth: 224)))
    #expect(!admitSyncManifest3399(modelType: "lfm3_vl", backend: "metal",
                                    keys: ["vision_tower.x", "language_model.y"], config: .init()))
    #expect(admitSyncManifest3399(modelType: "lfm2_dspark", backend: "mlx",
                                   keys: ["layers.0", "fc.0", "markov_head.0", "confidence_head.0"],
                                   config: .init(checkpointModelType: "qwen3", architecture: "Lfm2DSparkDraftModel")))
    #expect(!admitSyncManifest3399(modelType: "unknown", backend: "mlx", keys: [], config: .init()))
    #expect(admitSyncManifest3399(modelType: "sensenova_loop", backend: "mlx-affine",
                                   keys: ["model.layers.0.weight", "model.layers.0.scales", "model.layers.0.biases",
                                          "model.embed_tokens.weight"],
                                   config: .init(loopCount: 2, groupSize: 32, bits: 4)))
  }

  @Test func mtpDrafterCompatibility() {
    let target = DrafterConfig3399(vocabSize: 1000, hiddenSize: 512, heads: 8, kvHeads: 2, dtype: "float16",
                                   quantization: "affine", bits: 4, groupSize: 32, ropeTheta: 10000,
                                   ropeDimension: 32, tieEmbeddings: true, draftHorizon: 4)
    #expect(validateMTPDrafterCompatibility3399(target: target, draft: target))
    #expect(validateMTPDrafterCompatibility3399(target: target, draft: .init(
      vocabSize: 1000, hiddenSize: 512, heads: 8, kvHeads: 2, dtype: "float16", quantization: "affine",
      bits: 4, groupSize: 32, ropeTheta: 10000, ropeDimension: 32, tieEmbeddings: true, draftHorizon: 2)))
    #expect(!validateMTPDrafterCompatibility3399(target: target, draft: .init(
      vocabSize: 999, hiddenSize: 512, heads: 8, kvHeads: 2, dtype: "float16", quantization: "affine",
      bits: 4, groupSize: 32, ropeTheta: 10000, ropeDimension: 32, tieEmbeddings: true, draftHorizon: 2)))
  }

  @Test func branchBytesTakeWorstArm() {
    let items = [
      BranchByteItem3399(bytes: 100, alignment: 16, branch: [.init(forkId: 1, arm: 0)]),
      BranchByteItem3399(bytes: 200, alignment: 16, branch: [.init(forkId: 1, arm: 1)]),
      BranchByteItem3399(bytes: 50, alignment: 16, branch: []),
    ]
    #expect(computeMaxBranchBytes3399(items) == 258)
    #expect(computeMaxBranchBytes3399([]) == 0)
  }
}
