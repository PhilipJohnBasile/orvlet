# MPNet native adapter attribution

The MPNet graph and bidirectional relative-position bucket algorithm in
`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeMPNetEmbedding.swift`
are adapted from Hugging Face Transformers 5.17.0,
`src/transformers/models/mpnet/modeling_mpnet.py`.

Copyright 2018 The HuggingFace Inc. team, Microsoft Corporation.
Copyright (c) 2018, NVIDIA CORPORATION. All rights reserved.

The upstream source is licensed under the Apache License, Version 2.0. A complete copy
of that license is preserved in the repository's `LICENSE`. Original notices are retained
in the adapted source. Orvlet's modifications implement the inference graph using public
MLX operations, strict checkpoint admission and the existing embedding owner.

This attribution covers source code only. Model checkpoints are user-selected local
artifacts with their own licensing requirements; no checkpoint is redistributed by
this adapter or included in the application.
