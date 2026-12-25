// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Very large open models in the Model library (ledger row 2986; specs/large-models-model-library-rows-2300-2301.md,
// "Row 2986"). Pure constants read from the public Hugging Face file listings on 2026-11-01 (no weight file was
// downloaded) plus a planner that picks, for this Mac's real memory and disk, the largest variant that fits. Nothing
// here reads the network or the machine; callers pass the Mac's facts.
import type { OrvletEngineLicense } from "./orvlet-engine.js";
import { planModelRun, RUN_PLAN_SYSTEM_RESERVE_BYTES, RUN_PLAN_TURN_MARGIN_BYTES, type ModelRunPlan, type PlanVariant } from "./model-run-plan.js";

/** One downloadable build of a model, with the byte total the repository's file listing reported. */
export interface VeryLargeVariant {
  /** The repository whose file listing reported `totalBytes`. */
  readonly repository: string;
  readonly format: "GGUF" | "MLX" | "safetensors";
  readonly quantization: string;
  readonly totalBytes: number;
}

export interface VeryLargeOpenModel {
  readonly id: string;
  readonly name: string;
  readonly vendor: string;
  /** Vendor repository of the original weights. */
  readonly repository: string;
  /** Parameter counts as the model card reports them. */
  readonly totalParameters: number;
  readonly activeParameters: number;
  readonly mixtureOfExperts: boolean;
  readonly license: OrvletEngineLicense;
  /** Sorted by `totalBytes`, smallest first. */
  readonly variants: readonly VeryLargeVariant[];
  readonly summary: string;
}

/** A model the owner's list names but whose repository was not found on the Hub. */
export interface UnlistedLargeModel {
  readonly name: string;
  readonly note: string;
}

export const VERY_LARGE_SIZE_SOURCE =
  "File listings of the public Hugging Face repositories named on each variant, read 2026-11-01 and refreshed 2026-11-21 for Thinking Machines Inkling and November 2026 open-weight releases with no weight file downloaded for planning; parameter counts are the model cards' reports. Sizes are not read from files on this Mac.";

const apache: OrvletEngineLicense = {
  id: "apache-2.0", name: "Apache License 2.0", link: "https://www.apache.org/licenses/LICENSE-2.0",
  category: "permissive", requiresAcceptance: false, summary: "Open licence (Apache-2.0) as the repository's licence tag states.",
};
const mit: OrvletEngineLicense = {
  id: "mit", name: "MIT License", link: "https://opensource.org/license/mit",
  category: "permissive", requiresAcceptance: false, summary: "Open licence (MIT) as the repository's licence tag states.",
};
const openmdw: OrvletEngineLicense = {
  id: "openmdw-1.1", name: "OpenMDW 1.1", link: "https://huggingface.co/arcee-ai/Trinity-Large-Thinking",
  category: "unknown", requiresAcceptance: false,
  summary: "The vendor repository's licence tag is 'other' with licence name openmdw-1.1; its terms were not reviewed here, and some community GGUF repositories tag the same weights Apache-2.0.",
};
const kExaone: OrvletEngineLicense = {
  id: "k-exaone", name: "K-EXAONE licence", link: "https://huggingface.co/LGAI-EXAONE/K-EXAONE-236B-A23B",
  category: "restrictive", requiresAcceptance: false,
  summary: "A custom vendor licence (tag 'other', name k-exaone), not an OSI licence; its terms apply to use and redistribution and were not reviewed here.",
};
export const TENCENT_HY_LICENSE: OrvletEngineLicense = {
  id: "tencent-hy-license",
  name: "Tencent Hy License",
  link: "https://huggingface.co/tencent/Hy4-flash",
  category: "restrictive",
  requiresAcceptance: true,
  summary: "A custom Tencent vendor licence (Tencent Hy License), not an OSI licence; commercial, geographic and acceptable-use terms apply and require review and acceptance before downloading.",
};

const v = (repository: string, format: VeryLargeVariant["format"], quantization: string, totalBytes: number): VeryLargeVariant => ({ repository, format, quantization, totalBytes });

/** The listed models. Variant sizes are the summed byte sizes the Hub listing reports for the variant's files. */
export const VERY_LARGE_OPEN_MODELS: readonly VeryLargeOpenModel[] = [
  {
    id: "inkling", name: "Inkling", vendor: "Thinking Machines", repository: "thinkingmachines/Inkling",
    totalParameters: 975_000_000_000, activeParameters: 41_000_000_000, mixtureOfExperts: true, license: apache,
    summary: "A 66-layer sparse mixture of experts (6 of 256 routed experts plus 2 shared per token); the card reports 975B total and 41B active.",
    variants: [
      v("unsloth/inkling-GGUF", "GGUF", "UD-IQ1_S", 270_163_818_071),
      v("unsloth/inkling-GGUF", "GGUF", "UD-IQ1_M", 285_036_820_087),
      v("unsloth/inkling-GGUF", "GGUF", "UD-Q2_K_XL", 317_330_224_855),
      v("unsloth/inkling-GGUF", "GGUF", "UD-Q3_K_XL", 432_802_395_127),
      v("thinkingmachines/Inkling-NVFP4", "safetensors", "NVFP4", 581_484_697_288),
      v("unsloth/inkling-GGUF", "GGUF", "UD-Q4_K_XL", 587_040_864_663),
      v("unsloth/inkling-GGUF", "GGUF", "Q8_0", 856_755_583_751),
      v("unsloth/inkling-GGUF", "GGUF", "BF16", 1_894_278_563_239),
    ],
  },
  {
    id: "inkling-small", name: "Inkling Small", vendor: "Thinking Machines", repository: "thinkingmachines/Inkling-Small",
    totalParameters: 276_000_000_000, activeParameters: 12_000_000_000, mixtureOfExperts: true, license: apache,
    summary: "A 48-layer sparse mixture of experts (8 of 256 routed experts plus 2 shared per token, 256K context); 276B total and 12B active.",
    variants: [
      v("unsloth/Inkling-Small-GGUF", "GGUF", "UD-IQ1_S", 74_770_081_728),
      v("unsloth/Inkling-Small-GGUF", "GGUF", "UD-IQ1_M", 78_830_168_032),
      v("unsloth/Inkling-Small-GGUF", "GGUF", "UD-IQ2_XXS", 82_286_274_496),
      v("unsloth/Inkling-Small-GGUF", "GGUF", "UD-Q2_K_XL", 87_939_835_872),
      v("unsloth/Inkling-Small-GGUF", "GGUF", "UD-IQ3_XXS", 97_930_917_856),
      v("unsloth/Inkling-Small-GGUF", "GGUF", "UD-IQ3_S", 107_460_376_672),
      v("thinkingmachines/Inkling-Small-NVFP4", "safetensors", "NVFP4", 170_733_233_632),
      v("thinkingmachines/Inkling-Small", "safetensors", "BF16", 531_913_022_276),
    ],
  },
  {
    id: "inkling-2-small", name: "Inkling 2 Small", vendor: "Thinking Machines", repository: "thinkingmachines/Inkling-2-Small",
    totalParameters: 594_000_000_000, activeParameters: 17_000_000_000, mixtureOfExperts: true, license: apache,
    summary: "A 60-layer Inkling 2 sparse MoE with block attention residuals, short convolutions, and 1M context (594B total, 17B active).",
    variants: [
      v("unsloth/Inkling-2-Small-GGUF", "GGUF", "UD-IQ1_S", 171_728_749_504),
      v("unsloth/Inkling-2-Small-GGUF", "GGUF", "UD-IQ1_M", 178_544_755_584),
      v("unsloth/Inkling-2-Small-GGUF", "GGUF", "UD-Q2_K_XL", 204_969_055_296),
      v("unsloth/Inkling-2-Small-GGUF", "GGUF", "UD-Q4_K_XL", 354_150_001_600),
      v("thinkingmachines/Inkling-2-Small", "safetensors", "NVFP4/BF16", 393_480_084_520),
      v("thinkingmachines/Inkling-2-Small-MXFP8", "safetensors", "MXFP8", 622_803_514_224),
    ],
  },
  {
    id: "inkling-2-mini", name: "Inkling 2 Mini", vendor: "Thinking Machines", repository: "thinkingmachines/Inkling-2-Mini",
    totalParameters: 26_000_000_000, activeParameters: 3_400_000_000, mixtureOfExperts: true, license: apache,
    summary: "A 24-physical / 48-logical-layer looped multimodal MoE (8 of 128 routed experts, 1M context, vision projector); 26B total and 3.4B active.",
    variants: [
      v("unsloth/Inkling-2-Mini-GGUF", "GGUF", "UD-IQ1_S", 7_764_291_776),
      v("unsloth/Inkling-2-Mini-GGUF", "GGUF", "UD-Q2_K_XL", 9_138_715_328),
      v("unsloth/Inkling-2-Mini-GGUF", "GGUF", "UD-IQ3_XXS", 11_663_309_504),
      v("ggml-org/Inkling-2-Mini-GGUF", "GGUF", "IQ4_NL", 17_627_940_768),
      v("thinkingmachines/Inkling-2-Mini", "safetensors", "FP8/BF16", 20_161_820_584),
      v("ggml-org/Inkling-2-Mini-GGUF", "GGUF", "Q8_0", 27_820_099_264),
      v("ggml-org/Inkling-2-Mini-GGUF", "GGUF", "BF16", 52_226_509_504),
    ],
  },
  {
    id: "tml-d24-varloop-research", name: "TML d24 Varloop Research", vendor: "Thinking Machines", repository: "thinkingmachines/TML-d24-varloop-research",
    totalParameters: 26_000_000_000, activeParameters: 3_400_000_000, mixtureOfExperts: true, license: apache,
    summary: "Thinking Machines variable-loop research checkpoint (24 physical layers with per-token dynamic loop passes and 128 routed experts).",
    variants: [
      v("thinkingmachines/TML-d24-varloop-research", "safetensors", "FP8/BF16", 20_161_820_584),
    ],
  },
  {
    id: "trinity-large-thinking", name: "Trinity Large Thinking", vendor: "Arcee AI", repository: "arcee-ai/Trinity-Large-Thinking",
    totalParameters: 398_000_000_000, activeParameters: 13_000_000_000, mixtureOfExperts: true, license: openmdw,
    summary: "A reasoning-tuned sparse mixture of experts: about 398B parameters, about 13B active per token (4 active experts).",
    variants: [
      v("bartowski/arcee-ai_Trinity-Large-Thinking-GGUF", "GGUF", "IQ1_S", 81_217_277_760),
      v("bartowski/arcee-ai_Trinity-Large-Thinking-GGUF", "GGUF", "IQ1_M", 90_869_747_488),
      v("bartowski/arcee-ai_Trinity-Large-Thinking-GGUF", "GGUF", "IQ2_XXS", 105_975_729_984),
      v("bartowski/arcee-ai_Trinity-Large-Thinking-GGUF", "GGUF", "IQ2_XS", 118_241_709_856),
      v("bartowski/arcee-ai_Trinity-Large-Thinking-GGUF", "GGUF", "IQ2_S", 120_292_171_680),
      v("bartowski/arcee-ai_Trinity-Large-Thinking-GGUF", "GGUF", "IQ2_M", 133_011_136_416),
      v("bartowski/arcee-ai_Trinity-Large-Thinking-GGUF", "GGUF", "Q4_K_M", 241_848_238_432),
      v("mlx-community/Trinity-Large-Thinking-4bit", "MLX", "4-bit", 224_255_014_880),
      v("bartowski/arcee-ai_Trinity-Large-Thinking-GGUF", "GGUF", "Q8_0", 423_684_403_840),
      v("arcee-ai/Trinity-Large-Thinking", "safetensors", "BF16", 797_275_981_696),
    ].sort((a, b) => a.totalBytes - b.totalBytes),
  },
  {
    id: "dots-llm1-inst", name: "dots.llm1.inst", vendor: "rednote-hilab", repository: "rednote-hilab/dots.llm1.inst",
    totalParameters: 142_000_000_000, activeParameters: 14_000_000_000, mixtureOfExperts: true, license: mit,
    summary: "A mixture of experts with 142B total and 14B active parameters (card), 32K context.",
    variants: [
      v("unsloth/dots.llm1.inst-GGUF", "GGUF", "UD-IQ1_S", 48_252_571_488),
      v("unsloth/dots.llm1.inst-GGUF", "GGUF", "Q2_K", 58_126_970_912),
      v("unsloth/dots.llm1.inst-GGUF", "GGUF", "UD-Q3_K_XL", 69_564_428_320),
      v("mlx-community/dots.llm1.inst-mixed-4-6bit", "MLX", "mixed 4/6-bit", 86_085_905_592),
      v("unsloth/dots.llm1.inst-GGUF", "GGUF", "Q4_K_M", 94_484_008_992),
      v("unsloth/dots.llm1.inst-GGUF", "GGUF", "UD-Q5_K_XL", 108_437_594_272),
      v("unsloth/dots.llm1.inst-GGUF", "GGUF", "Q6_K", 128_145_571_968),
      v("unsloth/dots.llm1.inst-GGUF", "GGUF", "Q8_0", 151_799_296_032),
      v("rednote-hilab/dots.llm1.inst", "safetensors", "BF16", 285_551_799_624),
    ],
  },
  {
    id: "ernie-4-5-300b-a47b", name: "ERNIE-4.5 300B-A47B", vendor: "Baidu", repository: "baidu/ERNIE-4.5-300B-A47B-PT",
    totalParameters: 300_000_000_000, activeParameters: 47_000_000_000, mixtureOfExperts: true, license: apache,
    summary: "The largest ERNIE 4.5 text model: 300B total, 47B active (64 experts, 8 active). ERNIE 5.1 has no repository on the Hub, so none is listed.",
    variants: [
      v("unsloth/ERNIE-4.5-300B-A47B-PT-GGUF", "GGUF", "UD-IQ1_S", 86_483_435_296),
      v("unsloth/ERNIE-4.5-300B-A47B-PT-GGUF", "GGUF", "UD-IQ2_M", 105_736_339_360),
      v("unsloth/ERNIE-4.5-300B-A47B-PT-GGUF", "GGUF", "UD-Q2_K_XL", 114_619_875_200),
      v("unsloth/ERNIE-4.5-300B-A47B-PT-GGUF", "GGUF", "UD-IQ3_XXS", 125_152_296_832),
      v("unsloth/ERNIE-4.5-300B-A47B-PT-GGUF", "GGUF", "Q3_K_S", 129_116_635_008),
      v("unsloth/ERNIE-4.5-300B-A47B-PT-GGUF", "GGUF", "Q4_K_M", 180_155_744_256),
      v("unsloth/ERNIE-4.5-300B-A47B-PT-GGUF", "GGUF", "Q8_0", 318_285_513_152),
      v("baidu/ERNIE-4.5-300B-A47B-PT", "safetensors", "BF16", 601_002_863_904),
    ],
  },
  {
    id: "ernie-4-5-21b-a3b", name: "ERNIE-4.5 21B-A3B", vendor: "Baidu", repository: "baidu/ERNIE-4.5-21B-A3B-PT",
    totalParameters: 21_948_655_808, activeParameters: 3_000_000_000, mixtureOfExperts: true, license: apache,
    summary: "A smaller ERNIE 4.5 mixture of experts (about 22B total by the safetensors count, 3B active by its name).",
    variants: [v("baidu/ERNIE-4.5-21B-A3B-PT", "safetensors", "BF16", 43_906_845_592)],
  },
  {
    id: "ernie-4-5-0-3b", name: "ERNIE-4.5 0.3B", vendor: "Baidu", repository: "baidu/ERNIE-4.5-0.3B-PT",
    totalParameters: 360_748_032, activeParameters: 360_748_032, mixtureOfExperts: false, license: apache,
    summary: "The smallest ERNIE 4.5 text model, a dense 0.36B-parameter model by the safetensors count.",
    variants: [
      v("unsloth/ERNIE-4.5-0.3B-PT-GGUF", "GGUF", "Q4_K_M", 240_645_600),
      v("unsloth/ERNIE-4.5-0.3B-PT-GGUF", "GGUF", "Q8_0", 385_789_408),
      v("unsloth/ERNIE-4.5-0.3B-PT-GGUF", "GGUF", "F16", 723_955_168),
    ],
  },
  {
    id: "k-exaone-236b-a23b", name: "K-EXAONE 236B-A23B", vendor: "LG AI Research", repository: "LGAI-EXAONE/K-EXAONE-236B-A23B",
    totalParameters: 236_000_000_000, activeParameters: 23_000_000_000, mixtureOfExperts: true, license: kExaone,
    summary: "A mixture of experts with 236B total and 23B active parameters (the repository name and card).",
    variants: [
      v("mradermacher/K-EXAONE-236B-A23B-i1-GGUF", "GGUF", "i1-Q2_K", 86_501_458_432),
      v("mradermacher/K-EXAONE-236B-A23B-i1-GGUF", "GGUF", "i1-IQ3_XS", 96_820_871_680),
      v("mradermacher/K-EXAONE-236B-A23B-i1-GGUF", "GGUF", "i1-Q3_K_M", 113_340_662_272),
      v("mradermacher/K-EXAONE-236B-A23B-i1-GGUF", "GGUF", "i1-IQ4_XS", 126_417_207_808),
      v("LGAI-EXAONE/K-EXAONE-236B-A23B-GGUF", "GGUF", "Q4_K_M", 143_471_722_240),
      v("mlx-community/K-EXAONE-236B-A23B-6bit", "MLX", "6-bit", 192_258_907_390),
      v("LGAI-EXAONE/K-EXAONE-236B-A23B-GGUF", "GGUF", "Q8_0", 252_035_464_960),
      v("LGAI-EXAONE/K-EXAONE-236B-A23B", "safetensors", "BF16", 474_201_679_088),
    ],
  },
  {
    id: "k-exaone-2-0-750b-a37b", name: "K-EXAONE 2.0 750B-A37B", vendor: "LG AI Research", repository: "LGAI-EXAONE/K-EXAONE-2.0-750B-A37B",
    totalParameters: 749_357_484_800, activeParameters: 37_000_000_000, mixtureOfExperts: true, license: apache,
    summary: "A 750B mixture of experts with 37B active parameters (repository name); no GGUF repository from the vendor was found.",
    variants: [
      v("LGAI-EXAONE/K-EXAONE-2.0-750B-A37B-NVFP4", "safetensors", "NVFP4", 526_334_317_048),
      v("LGAI-EXAONE/K-EXAONE-2.0-750B-A37B-FP8", "safetensors", "FP8", 751_034_331_664),
      v("LGAI-EXAONE/K-EXAONE-2.0-750B-A37B", "safetensors", "BF16", 1_497_665_548_416),
    ],
  },
  {
    id: "hy4-flash",
    name: "Tencent Hy4-Flash",
    vendor: "Tencent",
    repository: "tencent/Hy4-flash",
    totalParameters: 224_000_000_000,
    activeParameters: 12_000_000_000,
    mixtureOfExperts: true,
    license: TENCENT_HY_LICENSE,
    summary: "LatentMoE with 64B SSD-offloaded Engram lookup tables (224B total, 12B active), 1M context, native text+image, and DFly speculative verification; community GGUF quants (49-70 GB trunk with split Engram) and official FP8/BF16 builds.",
    variants: [
      v("AtomicChat/Hy4-flash-GGUF", "GGUF", "IQ2_XXS (SSD Engram)", 49_000_000_000),
      v("AngelSlim/Hy4-flash-GGUF", "GGUF", "Q3_K_M (SSD Engram)", 70_000_000_000),
      v("nace-ai/Hy4-flash-MLX-3.1bit", "MLX", "3.1-bit (Q2_0 experts + SSD IQ4_NL Engram)", 85_458_814_095),
      v("nace-ai/Hy4-flash-GGUF", "GGUF", "WSP-IQ3_XXS", 87_800_000_000),
      v("nace-ai/Hy4-flash-GGUF", "GGUF", "Q4_K_M", 127_000_000_000),
      v("tencent/Hy4-flash-FP8", "safetensors", "FP8", 224_000_000_000),
      v("tencent/Hy4-flash", "safetensors", "BF16", 448_000_000_000),
    ],
  },
  {
    id: "hy4",
    name: "Tencent Hy4",
    vendor: "Tencent",
    repository: "tencent/Hy4",
    totalParameters: 1_548_000_000_000,
    activeParameters: 50_000_000_000,
    mixtureOfExperts: true,
    license: TENCENT_HY_LICENSE,
    summary: "Tencent Hy4 flagship MoE (`hy_v4`, 1.55 TB safetensors); requires multi-node/datacenter memory and cannot run resident on a 128 GiB Mac.",
    variants: [
      v("tencent/Hy4", "safetensors", "FP8/BF16", 1_548_929_907_774),
    ],
  },
  {
    id: "kimi-k3-1-pro",
    name: "Kimi K3.1 Pro",
    vendor: "Moonshot AI",
    repository: "moonshotai/Kimi-K3.1-Pro",
    totalParameters: 1_561_000_000_000,
    activeParameters: 64_000_000_000,
    mixtureOfExperts: true,
    license: mit,
    summary: "Moonshot AI Kimi K3.1 Pro flagship MoE (1.56 TB safetensors); cannot run resident on a 128 GiB Mac.",
    variants: [
      v("moonshotai/Kimi-K3.1-Pro", "safetensors", "FP8/BF16", 1_561_293_160_568),
    ],
  },
  {
    id: "maxwell-v1-flash",
    name: "Maxwell V1 Flash",
    vendor: "Maxwell",
    repository: "maxwell-model/Maxwell-V1-Flash",
    totalParameters: 73_600_000_000,
    activeParameters: 6_000_000_000,
    mixtureOfExperts: true,
    license: apache,
    summary: "45-layer sparse MoE (12 of 256 routed experts + shared expert, 512K context) published as FP8/BF16 safetensors.",
    variants: [
      v("maxwell-model/Maxwell-V1-Flash", "safetensors", "FP8/BF16", 73_625_607_468),
    ],
  },
  {
    id: "sensenova-loop-9b",
    name: "SenseNova Loop 9B",
    vendor: "SenseNova",
    repository: "sensenova/SenseNova-Loop-9B-Preview",
    totalParameters: 9_600_000_000,
    activeParameters: 9_600_000_000,
    mixtureOfExperts: false,
    license: apache,
    summary: "Shared-weight looped hybrid linear/full-attention 9B decoder with FP32 Sinkhorn mHC routing and official GGUF builds.",
    variants: [
      v("sensenova/SenseNova-Loop-9B-GGUF", "GGUF", "Q4_K_M", 5_818_631_072),
      v("sensenova/SenseNova-Loop-9B-GGUF", "GGUF", "Q5_K_M", 6_668_501_920),
      v("sensenova/SenseNova-Loop-9B-GGUF", "GGUF", "Q8_0", 9_798_648_736),
      v("sensenova/SenseNova-Loop-9B-GGUF", "GGUF", "BF16", 18_419_909_536),
      v("sensenova/SenseNova-Loop-9B-Preview", "safetensors", "BF16", 19_318_899_576),
    ],
  },
  {
    id: "olala-v1-0-mini-7a1b",
    name: "Olala v1.0 Mini 7A1B",
    vendor: "OVHaiLLM",
    repository: "OVHaiLLM/Olala-v1.0-mini-7A1B",
    totalParameters: 7_000_000_000,
    activeParameters: 1_000_000_000,
    mixtureOfExperts: true,
    license: apache,
    summary: "36-layer hybrid Mamba-3 + MLA sparse MoE (6 of 256 routed experts, 100K context, 7B total / 1B active) with official GGUF and safetensors.",
    variants: [
      v("OVHaiLLM/Olala-v1.0-mini-7A1B-GGUF", "GGUF", "Q5_K_M", 5_990_551_040),
      v("OVHaiLLM/Olala-v1.0-mini-7A1B-GGUF", "GGUF", "Q6_K", 6_306_979_040),
      v("OVHaiLLM/Olala-v1.0-mini-7A1B-GGUF", "GGUF", "Q8_0", 6_876_038_592),
      v("OVHaiLLM/Olala-v1.0-mini-7A1B", "safetensors", "BF16", 13_579_677_592),
      v("OVHaiLLM/Olala-v1.0-mini-7A1B-GGUF", "GGUF", "BF16", 13_594_188_096),
    ],
  },
  {
    id: "aion-1-0-instruct-2-3b",
    name: "Microsoft Aion 1.0 Instruct 2.3B",
    vendor: "Microsoft",
    repository: "microsoft/Aion-1.0-Instruct-2.3B",
    totalParameters: 2_300_000_000,
    activeParameters: 2_300_000_000,
    mixtureOfExperts: false,
    license: mit,
    summary: "Compact 2.3B hybrid sliding/full GQA decoder with per-head Q/K RMSNorm and YaRN full-attention RoPE (MIT).",
    variants: [
      v("microsoft/Aion-1.0-Instruct-2.3B", "safetensors", "BF16", 4_577_698_688),
    ],
  },
];

export const UNLISTED_LARGE_MODELS: readonly UnlistedLargeModel[] = [
  { name: "ERNIE 5.1", note: "No ERNIE 5.x repository exists on the Hugging Face Hub (searched 2026-11-01), so Orvlet lists none and plans none." },
];

export function veryLargeOpenModel(id: string): VeryLargeOpenModel | undefined {
  return VERY_LARGE_OPEN_MODELS.find((entry) => entry.id === id);
}

export interface VeryLargePlan {
  /** The largest variant whose weights plus the turn margin fit this Mac's resident budget; undefined when none does. */
  readonly largestFitting?: VeryLargeVariant;
  /** The smallest variant, named when nothing fits. */
  readonly smallest: VeryLargeVariant;
  readonly plan: ModelRunPlan;
  /** The resident budget used (memory minus the system reserve). */
  readonly budgetBytes?: number;
}

/**
 * Plans one listed model on this Mac without downloading anything. The variant is the largest by bytes whose weights fit
 * memory (the run-plan rule: weights + 2 GiB margin within memory minus 8 GiB); when none fits, the smallest is planned so
 * the verdict names it. SSD streaming of routed experts is never promised: no variant here has its file headers read, so
 * the plan has no streaming route and a model that does not fit resident is `cannot-run`.
 */
export function planVeryLargeModel(entry: VeryLargeOpenModel, mac: { totalMemoryBytes?: number; freeDiskBytes?: number }): VeryLargePlan {
  const sorted = [...entry.variants].sort((a, b) => a.totalBytes - b.totalBytes);
  const smallest = sorted[0]!;
  const budgetBytes = mac.totalMemoryBytes ? Math.max(mac.totalMemoryBytes - RUN_PLAN_SYSTEM_RESERVE_BYTES, 0) : undefined;
  const fitting = budgetBytes === undefined ? [] : sorted.filter((variant) => variant.totalBytes + RUN_PLAN_TURN_MARGIN_BYTES <= budgetBytes);
  const largestFitting = fitting[fitting.length - 1];
  const chosen = largestFitting ?? smallest;
  const planVariant: PlanVariant = {
    name: `${chosen.repository}:${chosen.quantization}`,
    format: chosen.format === "GGUF" ? "gguf" : "mlx",
    quantization: chosen.quantization,
    totalBytes: chosen.totalBytes,
    kvBytes: 0,
  };
  const plan = planModelRun(
    { repositoryId: chosen.repository, variants: [planVariant], mixtureOfExperts: entry.mixtureOfExperts, activeParameters: entry.activeParameters },
    { ...(mac.totalMemoryBytes !== undefined ? { totalMemoryBytes: mac.totalMemoryBytes } : {}), ...(mac.freeDiskBytes !== undefined ? { freeDiskBytes: mac.freeDiskBytes } : {}) },
  );
  return { ...(largestFitting ? { largestFitting } : {}), smallest, plan, ...(budgetBytes !== undefined ? { budgetBytes } : {}) };
}
