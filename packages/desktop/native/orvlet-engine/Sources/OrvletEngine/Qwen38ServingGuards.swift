// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU Qwen3.8 & Kapitsa 0.2.40 local serving admission guards (specs/qwen-execution-hardening.md §15).
// Covers Retina-safe vision max_pixels (4,194,304) + 32px ViT crop snapping, MoE shared_expert
// uniform-quantization invariants (admitting Q4 x Q8-g64, refusing Q4 x BF16), --profile fast
// no-op disclosure on Qwen3.5/3.6 MoE, and Qwen3.8 default preserve_thinking / reasoning_effort /
// empty-arguments tool-call normalization.

import Foundation

public enum Qwen38ReasoningEffort: String, Sendable, Equatable, CaseIterable {
    case low
    case medium
    case xhigh
}

public enum Qwen38ServingGuards {
    /// Kapitsa 0.2.40 defaults `image_max_pixels` to 1.2 MP, blurring Retina desktop captures.
    /// Raising to 4,194,304 (4 MP) preserves crisp Retina text while remaining bounded on UMA.
    public static let recommendedKapitsaImageMaxPixels: Int = 4_194_304

    /// Qwen2.5/3/3.5/3.6/3.8 ViT uses a 16px patch with 2x2 spatial merge -> 32px alignment grid.
    public static let vitGridMultiple: Int = 32

    /// Maximum allowed crop upscale factor when zooming a screenshot region for visual grounding.
    public static let maxZoomUpscaleFactor: Int = 8

    /// Qwen3.8 chat template defaults `preserve_thinking` to true and `reasoning_effort` to medium.
    public static let defaultQwen38PreserveThinking: Bool = true
    public static let defaultQwen38ReasoningEffort: Qwen38ReasoningEffort = .medium

    /// FM #101 LayerFit recipe keeping `shared_expert` frozen at Q4 alongside Q4 routed experts
    /// so Kapitsa preserves the Apple10 `moe8e` / `moe4` kernel path across all 40 layers.
    public static let layerFitRecipeBF16AttnGDNFrozenShared: String = "bf16_attn_gdn_frozen_shared"

    /// FP16 verify `half` min-normal safety floor (`>= 6.5e-5` vs IEEE binary16 min-normal `6.1035e-5`).
    public static let fp16VerifyHalfMinNormalRMSFloor: Double = 6.5e-5

    public static let supportedLayerFitGroupSizes: Set<Int> = [32, 64, 128]
    public static let supportedLayerFitTrunkOverrideBits: Set<Int> = [2, 3, 4, 5, 6, 8]

    /// Mixed edit+terminal RLVR efficiency-reward contract thresholds (`#3358`,
    /// `specs/qwen-execution-hardening.md` §17): codifies the Think-Pi RLVR finding where
    /// edit-loop-only RL cut turns/tokens on SWE-bench Pro while regressing Terminal-Bench 2.1.
    public static let rlvrMinEditToolTrajectoryShare: Double = 0.25
    public static let rlvrMinRawShellTrajectoryShare: Double = 0.25
    public static let rlvrMaxEfficiencyRewardWeight: Double = 0.25
    public static let rlvrMaxTerminalHoldoutRegressionPct: Double = 0.5

    public struct ViTAlignedCrop: Sendable, Equatable {
        public let width: Int
        public let height: Int
        public let upscaleFactor: Double
        public let gridUnit: Int

        public init(width: Int, height: Int, upscaleFactor: Double, gridUnit: Int) {
            self.width = width
            self.height = height
            self.upscaleFactor = upscaleFactor
            self.gridUnit = gridUnit
        }
    }

    /// Snaps a requested crop target size to `vitGridMultiple` (32px) multiples and enforces the
    /// `maxZoomUpscaleFactor` (8x) cap to eliminate secondary bicubic resampling blur.
    public static func alignCropToViTGrid(
        sourceWidth: Int,
        sourceHeight: Int,
        requestedScale: Double = 1.0,
        maxPixels: Int = recommendedKapitsaImageMaxPixels
    ) -> ViTAlignedCrop? {
        guard sourceWidth > 0, sourceHeight > 0, requestedScale.isFinite, requestedScale > 0, maxPixels >= vitGridMultiple * vitGridMultiple else {
            return nil
        }
        let clampedScale = min(requestedScale, Double(maxZoomUpscaleFactor))
        let rawWidth = Double(sourceWidth) * clampedScale
        let rawHeight = Double(sourceHeight) * clampedScale
        let pixelBudgetScale: Double
        if rawWidth * rawHeight > Double(maxPixels) {
            pixelBudgetScale = sqrt(Double(maxPixels) / (rawWidth * rawHeight))
        } else {
            pixelBudgetScale = 1.0
        }
        let grid = Double(vitGridMultiple)
        let alignedW = max(vitGridMultiple, Int((rawWidth * pixelBudgetScale / grid).rounded()) * vitGridMultiple)
        let alignedH = max(vitGridMultiple, Int((rawHeight * pixelBudgetScale / grid).rounded()) * vitGridMultiple)
        let effectiveScale = Double(alignedW) / Double(sourceWidth)
        return ViTAlignedCrop(
            width: alignedW,
            height: alignedH,
            upscaleFactor: effectiveScale,
            gridUnit: vitGridMultiple
        )
    }

    public enum MoESharedExpertFormatVerdict: Sendable, Equatable {
        case admitted(routedFormat: String, sharedFormat: String)
        case refused(code: String, message: String)
    }

    /// Validates the Kapitsa 0.2.40 fused Qwen3.5/3.6 MoE `routed-down x shared-down` kernel
    /// invariant (`same_format` across `shared_expert.{gate,up,down}` and refusing `Q4 x BF16`).
    public static func validateMoESharedExpertFormat(
        modelType: String,
        routedFormat: String,
        sharedGateFormat: String,
        sharedUpFormat: String,
        sharedDownFormat: String
    ) -> MoESharedExpertFormatVerdict {
        let normModel = modelType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let routed = canonicalFormat(routedFormat)
        let gate = canonicalFormat(sharedGateFormat)
        let up = canonicalFormat(sharedUpFormat)
        let down = canonicalFormat(sharedDownFormat)

        guard !routed.isEmpty, !gate.isEmpty, !up.isEmpty, !down.isEmpty else {
            return .refused(
                code: "missing_moe_quant_format",
                message: "All routed and shared_expert.{gate,up,down} formats must be declared."
            )
        }
        if gate != up || up != down {
            return .refused(
                code: "mismatched_shared_expert_format",
                message: "shared_expert.{gate,up,down} must use a uniform format (got gate=\(gate), up=\(up), down=\(down))."
            )
        }
        let isQwenMoE = normModel.contains("qwen3_5") || normModel.contains("qwen3_6") || normModel.contains("qwen3_next")
        if isQwenMoE && routed.hasPrefix("q4") && (down == "bf16" || down == "f16" || down == "fp16") {
            return .refused(
                code: "unsupported_q4_bf16_fused_shared_expert",
                message: "Fused Qwen MoE routed-down x shared-down refuses \(routed) x \(down); use uniform Q8-g64 or matching quantized shared_expert weights."
            )
        }
        return .admitted(routedFormat: routed, sharedFormat: down)
    }

    /// Discloses when `--profile fast` is a no-op on Qwen3.5/3.6 MoE models (`qwen35_ane.cpp:547`).
    public static func profileFastDisclosure(modelType: String, profile: String) -> String? {
        let normModel = modelType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normProfile = profile.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard normProfile == "fast" else { return nil }
        if normModel == "qwen3_5_moe" || normModel == "qwen3_6_moe" || normModel == "qwen3.5-moe" || normModel == "qwen3.6-moe" {
            return "--profile fast is a no-op on \(modelType) MoE models; serving uses the standard dense/MoE kernel path."
        }
        return nil
    }

    /// Normalizes Qwen3.8 empty/blank tool-call arguments to `{}` so parameterless tools never
    /// fail JSON object parsing or chat-template re-emission.
    public static func normalizeEmptyToolArguments(_ rawArguments: String?) -> String {
        guard let rawArguments else { return "{}" }
        let trimmed = rawArguments.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "{}" : rawArguments
    }

    public static func resolveQwen38ReasoningEffort(_ raw: String?) -> Qwen38ReasoningEffort {
        guard let raw else { return defaultQwen38ReasoningEffort }
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "low":
            return .low
        case "xhigh", "high":
            return .xhigh
        default:
            return .medium
        }
    }

    // MARK: - #3358 LayerFit Mixed-Precision `config.json` Inspector

    public struct LayerFitMixedPrecisionSummary: Sendable, Equatable {
        public let trunkBits: Int
        public let trunkGroupSize: Int
        public let visionTowerFormat: String
        public let mtpBits: Int
        public let mtpGroupSize: Int
        public let mtpOverrideKeys: [String]
        public let bf16AttentionOrGDNKeys: [String]
        public let sharedExpertFormats: [String: String]
        public let trunkPerLayerBitHistogram: [Int: Int]

        public init(
            trunkBits: Int,
            trunkGroupSize: Int,
            visionTowerFormat: String,
            mtpBits: Int,
            mtpGroupSize: Int,
            mtpOverrideKeys: [String],
            bf16AttentionOrGDNKeys: [String],
            sharedExpertFormats: [String: String],
            trunkPerLayerBitHistogram: [Int: Int] = [:]
        ) {
            self.trunkBits = trunkBits
            self.trunkGroupSize = trunkGroupSize
            self.visionTowerFormat = visionTowerFormat
            self.mtpBits = mtpBits
            self.mtpGroupSize = mtpGroupSize
            self.mtpOverrideKeys = mtpOverrideKeys
            self.bf16AttentionOrGDNKeys = bf16AttentionOrGDNKeys
            self.sharedExpertFormats = sharedExpertFormats
            self.trunkPerLayerBitHistogram = trunkPerLayerBitHistogram
        }
    }

    public enum LayerFitMixedPrecisionVerdict: Sendable, Equatable {
        case valid(LayerFitMixedPrecisionSummary)
        case invalid(code: String, message: String)
    }

    private static let quantizationScalarKeys: Set<String> = [
        "bits", "group_size", "mode", "quant_method", "wisp_quant_policy", "recipe",
    ]

    /// Pure-CPU inspector for LayerFit mixed-precision `config.json` bytes (`#3358`):
    /// validates a 4-bit trunk base, BF16/unquantized `vision_tower`, and 8-bit embedded `mtp.*`
    /// quantization sections.
    public static func inspectLayerFitMixedPrecisionConfig(_ data: Data) -> LayerFitMixedPrecisionVerdict {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return .invalid(
                code: "invalid_layerfit_json",
                message: "LayerFit config.json must decode to a JSON object."
            )
        }
        return inspectLayerFitMixedPrecisionConfig(root)
    }

    /// Pure-CPU inspector for a parsed LayerFit mixed-precision `config.json` dictionary (`#3358`).
    public static func inspectLayerFitMixedPrecisionConfig(_ root: [String: Any]) -> LayerFitMixedPrecisionVerdict {
        let textConfig = root["text_config"] as? [String: Any]
        let primary = (root["quantization"] as? [String: Any]) ?? (textConfig?["quantization"] as? [String: Any])
        let mirror = (root["quantization_config"] as? [String: Any]) ?? (textConfig?["quantization_config"] as? [String: Any])

        guard let quant = primary ?? mirror, !quant.isEmpty else {
            return .invalid(
                code: "missing_layerfit_quantization",
                message: "LayerFit config.json requires a non-empty quantization section."
            )
        }

        if let primary, let mirror {
            let pBits = parseInt(primary["bits"])
            let mBits = parseInt(mirror["bits"])
            let pGroup = parseInt(primary["group_size"])
            let mGroup = parseInt(mirror["group_size"])
            if pBits != mBits || pGroup != mGroup {
                return .invalid(
                    code: "mismatched_quantization_mirror",
                    message: "quantization and quantization_config disagree on base bits or group_size."
                )
            }
        }

        guard let trunkBits = parseInt(quant["bits"]),
              let trunkGroupSize = parseInt(quant["group_size"]),
              trunkBits == 4,
              supportedLayerFitGroupSizes.contains(trunkGroupSize) else {
            return .invalid(
                code: "invalid_layerfit_trunk_quantization",
                message: "LayerFit mixed-precision requires a 4-bit trunk with group_size in {32, 64, 128}."
            )
        }

        var visionBF16Declared = false
        var mtpKeys: [String] = []
        var mtpGroupSizes: Set<Int> = []
        var bf16AttnGDNKeys: [String] = []
        var sharedFormats: [String: String] = [:]
        var trunkBitHistogram: [Int: Int] = [:]

        for key in quant.keys.sorted() where !quantizationScalarKeys.contains(key) {
            let rawValue = quant[key]
            let lowerKey = key.lowercased()
            let isVisionKey = lowerKey == "vision_tower"
                || lowerKey.hasPrefix("vision_tower.")
                || lowerKey == "visual"
                || lowerKey.hasPrefix("visual.")
                || lowerKey.contains(".vision_tower")
            let isMTPKey = lowerKey == "mtp"
                || lowerKey.hasPrefix("mtp.")
                || lowerKey.contains(".mtp.")
                || lowerKey.hasSuffix(".mtp")
            let isAttnOrGDN = lowerKey.contains("self_attn") || lowerKey.contains("linear_attn")
            let isSharedExpert = lowerKey.contains("shared_expert")

            if isVisionKey {
                if Self.isBF16OrSkippedQuantEntry(rawValue) {
                    visionBF16Declared = true
                } else {
                    return .invalid(
                        code: "invalid_layerfit_vision_tower_precision",
                        message: "LayerFit vision_tower override '\(key)' must remain BF16/unquantized, not low-bit quantized."
                    )
                }
                continue
            }

            if isMTPKey {
                guard let entry = rawValue as? [String: Any],
                      let bits = parseInt(entry["bits"]),
                      bits == 8 else {
                    return .invalid(
                        code: "invalid_layerfit_mtp_quantization",
                        message: "LayerFit embedded MTP section '\(key)' must declare 8-bit quantization."
                    )
                }
                let groupSize = parseInt(entry["group_size"]) ?? trunkGroupSize
                guard supportedLayerFitGroupSizes.contains(groupSize) else {
                    return .invalid(
                        code: "invalid_layerfit_mtp_group_size",
                        message: "LayerFit embedded MTP section '\(key)' has unsupported group_size \(groupSize)."
                    )
                }
                mtpKeys.append(key)
                mtpGroupSizes.insert(groupSize)
                continue
            }

            if isAttnOrGDN && Self.isBF16OrSkippedQuantEntry(rawValue) {
                bf16AttnGDNKeys.append(key)
            }

            if isSharedExpert {
                if Self.isBF16OrSkippedQuantEntry(rawValue) {
                    sharedFormats[key] = "bf16"
                } else if let entry = rawValue as? [String: Any], let bits = parseInt(entry["bits"]) {
                    sharedFormats[key] = "q\(bits)"
                } else {
                    return .invalid(
                        code: "invalid_layerfit_shared_expert_entry",
                        message: "LayerFit shared_expert override '\(key)' is malformed."
                    )
                }
            }

            if let entry = rawValue as? [String: Any], let bits = parseInt(entry["bits"]) {
                guard supportedLayerFitTrunkOverrideBits.contains(bits) || bits == 16 else {
                    return .invalid(
                        code: "invalid_layerfit_trunk_override_bits",
                        message: "LayerFit trunk override '\(key)' declares unsupported bit width \(bits)."
                    )
                }
                if bits != 16 {
                    let groupSize = parseInt(entry["group_size"]) ?? trunkGroupSize
                    guard supportedLayerFitGroupSizes.contains(groupSize) else {
                        return .invalid(
                            code: "invalid_layerfit_trunk_override_group_size",
                            message: "LayerFit trunk override '\(key)' has unsupported group_size \(groupSize)."
                        )
                    }
                    trunkBitHistogram[bits, default: 0] += 1
                }
            }
        }

        // Real LayerFit MLX-VLM checkpoints (e.g. `Qwen3.8-27B-think-pi-adapted-LayerFit-MLX-4bit`)
        // preserve `vision_tower` in BF16 by declaring `vision_config` + BF16 root/text dtype and
        // omitting `vision_tower.*` keys from `quantization`.
        if !visionBF16Declared,
           let visionConfig = root["vision_config"] as? [String: Any],
           !visionConfig.isEmpty,
           Self.declaresBF16Dtype(root: root, textConfig: textConfig) {
            visionBF16Declared = true
        }

        // Real LayerFit checkpoints declare embedded 8-bit MTP quantization via top-level
        // `mtplx_mtp_quantization` (alongside `text_config.mtp_num_hidden_layers >= 1`).
        if mtpKeys.isEmpty, let mtplx = root["mtplx_mtp_quantization"] as? [String: Any] {
            if mtplx["prequantized"] as? Bool == false {
                return .invalid(
                    code: "invalid_layerfit_mtp_quantization",
                    message: "LayerFit mtplx_mtp_quantization declares prequantized=false instead of 8-bit prequantized weights."
                )
            }
            guard let bits = parseInt(mtplx["bits"]), bits == 8 else {
                return .invalid(
                    code: "invalid_layerfit_mtp_quantization",
                    message: "LayerFit mtplx_mtp_quantization must declare 8-bit quantization."
                )
            }
            let groupSize = parseInt(mtplx["group_size"]) ?? trunkGroupSize
            guard supportedLayerFitGroupSizes.contains(groupSize) else {
                return .invalid(
                    code: "invalid_layerfit_mtp_group_size",
                    message: "LayerFit mtplx_mtp_quantization has unsupported group_size \(groupSize)."
                )
            }
            let mtpLayers = parseInt(textConfig?["mtp_num_hidden_layers"]) ?? parseInt(root["mtp_num_hidden_layers"])
            if let mtpLayers, mtpLayers < 1 {
                return .invalid(
                    code: "missing_or_inconsistent_layerfit_mtp_quantization",
                    message: "LayerFit mtplx_mtp_quantization requires mtp_num_hidden_layers >= 1."
                )
            }
            mtpKeys.append("mtplx_mtp_quantization")
            mtpGroupSizes.insert(groupSize)
        }

        if !visionBF16Declared {
            return .invalid(
                code: "missing_layerfit_bf16_vision_tower",
                message: "LayerFit mixed-precision config.json must explicitly preserve vision_tower in BF16."
            )
        }

        guard !mtpKeys.isEmpty, let mtpGroupSize = mtpGroupSizes.min(), mtpGroupSizes.count == 1 else {
            return .invalid(
                code: "missing_or_inconsistent_layerfit_mtp_quantization",
                message: "LayerFit mixed-precision config.json requires uniform 8-bit embedded mtp.* quantization overrides."
            )
        }

        return .valid(
            LayerFitMixedPrecisionSummary(
                trunkBits: trunkBits,
                trunkGroupSize: trunkGroupSize,
                visionTowerFormat: "bf16",
                mtpBits: 8,
                mtpGroupSize: mtpGroupSize,
                mtpOverrideKeys: mtpKeys,
                bf16AttentionOrGDNKeys: bf16AttnGDNKeys,
                sharedExpertFormats: sharedFormats,
                trunkPerLayerBitHistogram: trunkBitHistogram
            )
        )
    }

    // MARK: - FM #101 (`bf16_attn_gdn_frozen_shared` Apple10 `moe8e` Guard & FP16 RMS Floor)

    public struct FrozenSharedExpertGuardAssessment: Sendable, Equatable {
        public let recipe: String
        public let passed: Bool
        public let apple10MoE8EFastPathPreserved: Bool
        public let downgradesApple10MoE8E: Bool
        public let meetsMedianDeltaRMSFloor: Bool
        public let flags: [String]
        public let warning: String?

        public init(
            recipe: String,
            passed: Bool,
            apple10MoE8EFastPathPreserved: Bool,
            downgradesApple10MoE8E: Bool,
            meetsMedianDeltaRMSFloor: Bool,
            flags: [String],
            warning: String?
        ) {
            self.recipe = recipe
            self.passed = passed
            self.apple10MoE8EFastPathPreserved = apple10MoE8EFastPathPreserved
            self.downgradesApple10MoE8E = downgradesApple10MoE8E
            self.meetsMedianDeltaRMSFloor = meetsMedianDeltaRMSFloor
            self.flags = flags
            self.warning = warning
        }
    }

    /// Evaluates the FM #101 `bf16_attn_gdn_frozen_shared` guard:
    /// - Flags when `shared_expert` tensors are promoted to `Q8` while routed experts remain `Q4`
    ///   (Kapitsa downgrades all 40 MoE layers off Apple10 `moe8e`/`moe4`, costing `-20%` tok/s).
    /// - Enforces `medianDeltaRMS >= 6.5e-5` (FP16 verify `half` min-normal floor).
    public static func evaluateBF16AttnGDNFrozenSharedGuard(
        routedExpertFormat: String,
        sharedExpertFormat: String,
        medianDeltaRMS: Double,
        recipe: String = layerFitRecipeBF16AttnGDNFrozenShared
    ) -> FrozenSharedExpertGuardAssessment {
        let normRecipe = recipe.trimmingCharacters(in: .whitespacesAndNewlines)
        let routed = canonicalFormat(routedExpertFormat)
        let shared = canonicalFormat(sharedExpertFormat)
        let meetsRMS = medianDeltaRMS.isFinite && medianDeltaRMS >= fp16VerifyHalfMinNormalRMSFloor

        var flags: [String] = []
        var warnings: [String] = []
        var downgradesApple10 = false
        var apple10Preserved = true

        if normRecipe != layerFitRecipeBF16AttnGDNFrozenShared {
            flags.append("unexpected_layerfit_recipe")
            warnings.append("Expected LayerFit recipe '\(layerFitRecipeBF16AttnGDNFrozenShared)', got '\(normRecipe)'.")
        }

        if !isQ4Format(routed) {
            apple10Preserved = false
            flags.append("routed_experts_not_q4")
            warnings.append("Expected Q4 routed experts for \(layerFitRecipeBF16AttnGDNFrozenShared), got '\(routed)'.")
        } else if isQ8Format(shared) {
            downgradesApple10 = true
            apple10Preserved = false
            flags.append("fm101_shared_expert_q8_downgrades_apple10_moe8e")
            warnings.append(
                "FM #101 (\(layerFitRecipeBF16AttnGDNFrozenShared)): promoting shared_expert to \(shared) while routed experts stay \(routed) downgrades all 40 layers off Apple10 moe8e/moe4 (-20% tok/s); keep shared_expert frozen at Q4."
            )
        } else if !isQ4Format(shared) {
            apple10Preserved = false
            flags.append("shared_expert_not_frozen_q4")
            warnings.append(
                "FM #101 (\(layerFitRecipeBF16AttnGDNFrozenShared)): shared_expert format '\(shared)' is not frozen at Q4 alongside \(routed) routed experts."
            )
        }

        if !meetsRMS {
            flags.append("median_delta_rms_below_fp16_half_min_normal_floor")
            warnings.append(
                "LayerFit medianDeltaRMS (\(medianDeltaRMS)) is below the FP16 verify half min-normal floor (\(fp16VerifyHalfMinNormalRMSFloor))."
            )
        }

        return FrozenSharedExpertGuardAssessment(
            recipe: normRecipe,
            passed: flags.isEmpty,
            apple10MoE8EFastPathPreserved: apple10Preserved,
            downgradesApple10MoE8E: downgradesApple10,
            meetsMedianDeltaRMSFloor: meetsRMS,
            flags: flags,
            warning: warnings.isEmpty ? nil : warnings.joined(separator: " ")
        )
    }

    /// Evaluates FM #101 directly against a LayerFit mixed-precision summary and `medianDeltaRMS`.
    public static func evaluateBF16AttnGDNFrozenSharedGuard(
        summary: LayerFitMixedPrecisionSummary,
        medianDeltaRMS: Double,
        recipe: String = layerFitRecipeBF16AttnGDNFrozenShared
    ) -> FrozenSharedExpertGuardAssessment {
        let routedFormat = "q\(summary.trunkBits)"
        let sharedFormat: String
        if summary.sharedExpertFormats.values.contains(where: { isQ8Format($0) }) {
            sharedFormat = "q8"
        } else if let nonQ4 = summary.sharedExpertFormats.values.sorted().first(where: { !isQ4Format($0) }) {
            sharedFormat = nonQ4
        } else {
            sharedFormat = routedFormat
        }
        return evaluateBF16AttnGDNFrozenSharedGuard(
            routedExpertFormat: routedFormat,
            sharedExpertFormat: sharedFormat,
            medianDeltaRMS: medianDeltaRMS,
            recipe: recipe
        )
    }

    // MARK: - #3358 Mixed Edit+Terminal RLVR Efficiency-Reward Guidance

    public struct RLVREfficiencyRewardAssessment: Sendable, Equatable {
        public let passed: Bool
        public let editTrajectoryShare: Double
        public let rawShellTrajectoryShare: Double
        public let efficiencyRewardWeight: Double
        public let terminalRegressionPct: Double
        public let flags: [String]
        public let warning: String?

        public init(
            passed: Bool,
            editTrajectoryShare: Double,
            rawShellTrajectoryShare: Double,
            efficiencyRewardWeight: Double,
            terminalRegressionPct: Double,
            flags: [String],
            warning: String?
        ) {
            self.passed = passed
            self.editTrajectoryShare = editTrajectoryShare
            self.rawShellTrajectoryShare = rawShellTrajectoryShare
            self.efficiencyRewardWeight = efficiencyRewardWeight
            self.terminalRegressionPct = terminalRegressionPct
            self.flags = flags
            self.warning = warning
        }
    }

    /// Evaluates the `#3358` Think-Pi mixed edit+terminal RLVR efficiency-reward contract:
    /// requires both structured edit-tool and raw-shell trajectories (`>= 25%` each), bounds the
    /// turn/token efficiency-reward weight (`<= 0.25`) strictly on passing tasks, and refuses
    /// terminal holdout regressions exceeding `0.5` percentage points.
    public static func evaluateMixedEditTerminalRLVRContract(
        editTrajectoryCount: Int,
        rawShellTrajectoryCount: Int,
        otherTrajectoryCount: Int = 0,
        efficiencyRewardWeight: Double,
        efficiencyRewardRequiresPass: Bool,
        baselineTerminalPassRatePct: Double,
        candidateTerminalPassRatePct: Double,
        baselineEditPassRatePct: Double? = nil,
        candidateEditPassRatePct: Double? = nil
    ) -> RLVREfficiencyRewardAssessment {
        let total = editTrajectoryCount + rawShellTrajectoryCount + otherTrajectoryCount
        var flags: [String] = []
        var warnings: [String] = []

        guard editTrajectoryCount >= 0, rawShellTrajectoryCount >= 0, otherTrajectoryCount >= 0,
              total > 0,
              efficiencyRewardWeight.isFinite,
              baselineTerminalPassRatePct.isFinite, (0...100).contains(baselineTerminalPassRatePct),
              candidateTerminalPassRatePct.isFinite, (0...100).contains(candidateTerminalPassRatePct) else {
            return RLVREfficiencyRewardAssessment(
                passed: false,
                editTrajectoryShare: 0,
                rawShellTrajectoryShare: 0,
                efficiencyRewardWeight: efficiencyRewardWeight.isFinite ? efficiencyRewardWeight : -1,
                terminalRegressionPct: 0,
                flags: ["invalid_rlvr_contract_inputs"],
                warning: "RLVR contract inputs must contain finite percentages in [0, 100] and a positive trajectory count."
            )
        }

        let editShare = Double(editTrajectoryCount) / Double(total)
        let shellShare = Double(rawShellTrajectoryCount) / Double(total)
        let terminalRegression = max(0, baselineTerminalPassRatePct - candidateTerminalPassRatePct)

        if editShare < rlvrMinEditToolTrajectoryShare {
            flags.append("missing_edit_tool_trajectory_share")
            warnings.append("Structured edit-tool trajectory share (\(String(format: "%.2f", editShare))) is below minimum \(rlvrMinEditToolTrajectoryShare).")
        }
        if shellShare < rlvrMinRawShellTrajectoryShare {
            flags.append("missing_raw_shell_trajectory_share")
            warnings.append("Raw-shell trajectory share (\(String(format: "%.2f", shellShare))) is below minimum \(rlvrMinRawShellTrajectoryShare); edit-loop-only RL risks Terminal-Bench regression.")
        }
        if efficiencyRewardWeight < 0 || efficiencyRewardWeight > rlvrMaxEfficiencyRewardWeight {
            flags.append("unbounded_efficiency_reward_weight")
            warnings.append("Efficiency reward weight (\(efficiencyRewardWeight)) must lie within [0, \(rlvrMaxEfficiencyRewardWeight)].")
        }
        if efficiencyRewardWeight > 0 && !efficiencyRewardRequiresPass {
            flags.append("efficiency_reward_not_gated_on_pass")
            warnings.append("Efficiency rewards must be gated on verified task pass so short failures are never rewarded.")
        }
        if terminalRegression > rlvrMaxTerminalHoldoutRegressionPct {
            flags.append("terminal_holdout_regression_exceeds_gate")
            warnings.append("Terminal holdout regressed by \(String(format: "%.2f", terminalRegression)) pt (gate <= \(rlvrMaxTerminalHoldoutRegressionPct) pt).")
        }
        if let baseEdit = baselineEditPassRatePct, let candEdit = candidateEditPassRatePct {
            if !baseEdit.isFinite || !candEdit.isFinite || !(0...100).contains(baseEdit) || !(0...100).contains(candEdit) {
                flags.append("invalid_rlvr_contract_inputs")
                warnings.append("Edit holdout pass rates must lie within [0, 100].")
            } else if baseEdit - candEdit > rlvrMaxTerminalHoldoutRegressionPct {
                flags.append("edit_holdout_regression_exceeds_gate")
                warnings.append("Edit holdout regressed by \(String(format: "%.2f", baseEdit - candEdit)) pt.")
            }
        }

        return RLVREfficiencyRewardAssessment(
            passed: flags.isEmpty,
            editTrajectoryShare: editShare,
            rawShellTrajectoryShare: shellShare,
            efficiencyRewardWeight: efficiencyRewardWeight,
            terminalRegressionPct: terminalRegression,
            flags: flags,
            warning: warnings.isEmpty ? nil : warnings.joined(separator: " ")
        )
    }

    private static func declaresBF16Dtype(root: [String: Any], textConfig: [String: Any]?) -> Bool {
        for container in [root, textConfig ?? [:]] {
            for key in ["dtype", "torch_dtype"] {
                if let text = (container[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                   text == "bf16" || text == "bfloat16" {
                    return true
                }
            }
        }
        return false
    }

    private static func isBF16OrSkippedQuantEntry(_ raw: Any?) -> Bool {
        if let boolVal = raw as? Bool {
            // In MLX `config.json`, `"vision_tower": false` skips affine quantization and preserves BF16.
            return boolVal == false
        }
        guard let dict = raw as? [String: Any] else { return false }
        if let bits = parseInt(dict["bits"]) {
            return bits == 16
        }
        for key in ["dtype", "torch_dtype", "mode"] {
            if let text = (dict[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
               text == "bf16" || text == "bfloat16" {
                return true
            }
        }
        return false
    }

    private static func parseInt(_ raw: Any?) -> Int? {
        if let intVal = raw as? Int { return intVal }
        if let num = raw as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() { return nil }
            return Int(exactly: num.doubleValue)
        }
        return nil
    }

    private static func isQ4Format(_ canonical: String) -> Bool {
        canonical == "q4" || canonical.hasPrefix("q4-") || canonical.hasPrefix("q4_") || canonical == "4bit"
    }

    private static func isQ8Format(_ canonical: String) -> Bool {
        canonical == "q8" || canonical.hasPrefix("q8-") || canonical.hasPrefix("q8_") || canonical == "8bit"
    }

    private static func canonicalFormat(_ value: String) -> String {
        value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }
}
