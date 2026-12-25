# MiniMax and Kimi families in the Orvlet Engine (row 2915)

- MiniMax-M2 / M2.1 (`model_type: minimax_m2`, including REAP-pruned checkpoints): the engine registers this type on the MLX Swift LM `minimax`
  module, as mlx-lm does (`minimax_m2` -> `minimax`). Tool calls use the existing `minimax_m2` invoke-tag parser. Checkpoints that lack
  `rotary_dim` or `shared_intermediate_size` are refused at decode, never guessed.
- MiniMax-M3.1-Flash (252 GB) does not fit this 137 GB Mac; the checkpoint on disk is 10 of 48 shards. `NativeMiniMaxM3Row2299` covers M3 separately.
- Kimi: Kimi-Linear (linear attention + MLA) as GGUF is a hybrid layout that needs its own admission adapter; Kimi-K3 GGUFs start at 466 GB.
  Neither is claimed until a real run proves it.
