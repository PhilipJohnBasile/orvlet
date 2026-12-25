# Naive-N0.5-Flash / JANGH2 and DeepSeek V4 native adapter attribution

The `naive_n05_flash` architecture graph, JANGH2 format admission and codebook
decode kernel math in

- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeNaiveN05Contract.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeNaiveN05Math.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeNaiveN05FlashModel.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeJANGHFormat.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeJANGHKernels.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeJANGHExperts.swift`

are adapted from Osaurus `osaurus-ai/vmlx-swift` at revision
`a428d30f64cf38ac9ee19a65c5c7cace8752b053`
(<https://github.com/osaurus-ai/vmlx-swift>), files
`Libraries/MLXLLM/Models/NaiveN05Flash*.swift`,
`Libraries/MLXLMCommon/NaiveN05ArchitectureContract.swift`,
`Libraries/MLXLMCommon/JANGH*.swift` and `Libraries/MLXLMCommon/JANGTQDenseLinear.swift`-adjacent
decode snippets, themselves ports of the NaiveAI/Naive-N0.5-Flash reference
architecture (vendor revision `0235b3b`).

The `deepseek_v4` architecture graph, math helpers and compressor/cache in
`NativeDeepseekV4Contract.swift`, `NativeDeepseekV4Math.swift`,
`NativeDeepseekV4Compressor.swift` and `NativeDeepseekV4Model.swift` are
adapted from the same revision's `Libraries/MLXLLM/Models/DeepseekV4.swift`,
`DeepseekV4Configuration.swift`, `DeepseekV4MathHelpers.swift` and
`DeepseekV4Compressor.swift` (DeepSeek V4 reference architecture).

Repository license: MIT, `LICENSE` retained byte-for-byte as
`third-party/upstream/44326a4ea062241ae6fc26ee2ec90bdc81af7eb7b9d3966181b733fa69d42057.txt`
(SHA-256 `44326a4ea062241ae6fc26ee2ec90bdc81af7eb7b9d3966181b733fa69d42057`;
copyright line `Copyright (c) 2023 ml-explore`). Individual adapted files carry
the header `Copyright © 2026 Osaurus. All rights reserved.`; that header text
is preserved in the adapted source of `NativeJANGHKernels.swift` and the NOTICE
of `NativeJANGHFormat.swift` / `NativeJANGHExperts.swift`. Both notices are
recorded here without inference about which governs each file; the repository
license terms apply as published.

Upstream source hashes at the pinned revision (SHA-256):

- `Libraries/MLXLLM/Models/NaiveN05Flash.swift` —
  `dc2815e11bf0e2b9ff29e5080245ab95d97a42f0434d4263b1af8bcc0855689b`
- `Libraries/MLXLMCommon/JANGHDecodeQDot.swift` —
  `ea773be4335f117901897f14d313eecc27ab65a6401cf7113d56d554233819cc`
- `Libraries/MLXLMCommon/JANGHRowRotation.swift` —
  `b09f1d61f6433fd461ea9a5f2b12265113b0ea5a19aac2d43d7e3ab7927c5cd6`
- `Libraries/MLXLMCommon/JANGHFusedGateUpKernel.swift` —
  `e73fc35b7c39748b78567d501b2d5e74f5f2c530852e01dd0d714e819e621317`
- `Libraries/MLXLMCommon/JANGHWeightedDownKernel.swift` —
  `90668b05ff70facdb41354fdb15b634ec5b40bc7f1703c909c324425a24ed7d0`
- `Libraries/MLXLMCommon/JANGHFormatContract.swift` —
  `13a9650cb64440b88a8e39d9179dad94fc97cf4ded80d6b255b37a21c0238e54`
- `Libraries/MLXLMCommon/NaiveN05ArchitectureContract.swift` —
  `c90f428ae580a10177e6778d8a4665da617d71edbeed4ae17c51de5b61b6607e`

`Libraries/MLXLMCommon/JANGHConfigurationPartition.swift`,
`JANGHTensorIndexPlan.swift`, `JANGHRoutedExpertLayer.swift`,
`JANGHRoutedDecodeBlock.swift`, `NaiveN05FlashMath.swift` and
`NaiveN05FlashCache.swift` supply the remaining adapted contract rules,
packing order (lsb-bitstream rows, LSB-first per UInt32), odd-cubic level law
`u·(α + β·u²)`, Hadamard-32 butterfly (`1/√32`) and the decode/prefill
numerics contract.

Orvlet's modifications adapt the graph and kernels to public MLX Swift
operations and `MLXFast.metalKernel`, replace the fork's mapped-bank storage
with ordinary strict-loaded module parameters, and add directory-level
safetensors admission, hybrid cache pricing and Orvlet error contracts.
This attribution covers source code only. Model checkpoints are user-selected
local artifacts with their own licensing requirements; no checkpoint is
redistributed by this adapter or included in the application.
