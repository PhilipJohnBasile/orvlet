# Wisp-2 0.8B in the Model library and file editor

Wisp-2 0.8B is a text-only MLX fill-in-the-middle (FIM) code-completion model for
editor ghost text. The Starter shelf and the local Explore list describe its
editor role. Its author reports 27.49 ms median warm keystroke latency on an
M5 Max in the model card. That measurement is from the author's runtime.

- Artifact: [philipjohnbasile/Wisp-2-0.8B-MLX-8bit](https://huggingface.co/philipjohnbasile/Wisp-2-0.8B-MLX-8bit)
  at `f744fc611e54ba2a4322d53d649a4537e981f90f`, ungated, Apache-2.0.
  No weights are bundled. The shelf requests the pinned checkpoint, tokenizer, MTP assets, LICENSE and NOTICE, totaling
  895,847,085 bytes (about 854 MiB) at this pin, including the MTP sidecar and its 262,272-byte d2t.npy vocabulary map.
- Hardware: Apple Silicon macOS with at least 8 GB of unified memory, allowing
  the same 0.5 GiB difference between advertised and reported memory as Flint.
  Missing facts disable Download. The card advises 2 GiB of free disk; the
  download manager owns the free-space check and install.
- Download requires a click on the Starter card or in Settings → Appearance →
  File editor → AI completions. These recommendations use local hardware and
  installed/download state. Opening them sends no Hub request. Download uses
  the existing pinned request, license admission, checksums and atomic install.
  A failed pin has no fallback revision.
- **Use for editor completions** uses an installed MLX catalog entry and
  registers its exact id with the genuine Orvlet Engine provider if needed.
  It saves only the renderer's Completion model preference. The chat selection
  and the AI completions switch are separate controls. The normal raw
  completion route loads the model when requested.
- The checkpoint has a nested `text_config` and no `vision_config`. The engine
  uses the registered `qwen3_5` language loader. Its `quantization` section
  declares scalar metadata key `"wisp_quant_policy": "all8"` alongside `bits`
  and `group_size`; `NativeOQFormatPreflight` and the pinned `BaseConfiguration`
  patch (`mlx-swift-lm-base-configuration-wisp-policy.patch`) treat
  `wisp_quant_policy` as non-layer scalar metadata instead of a per-layer
  override object. At the pinned MLXLMCommon revision, without a shard index the
  `model*.safetensors` convention selects `model.safetensors` and leaves
  `mtp.safetensors` to the separate native MTP path.
- When `mtp_config.json` (`schema_version == "wisp_mtp_config_v2"`),
  `mtp.safetensors`, and `d2t.npy` are present, `OrvletEngine` validates the
  contract and `d2t.npy` fail-closed, loads the native Swift MLX Wisp-2 MTP
  drafter (`NativeWisp2MTPDraftModel`) with its quantize-then-slice 65,536-token
  `d2t` draft head, automatically enables `recommended_draft_depth: 3` on
  compatible default loads, and serves raw FIM `/v1/completions` turns through
  a dedicated multi-anchor hybrid GDN + full-attention prefix cache isolated
  from chat prompt caches (`specs/orvlet-engine-wisp2-mtp.md`). Real-weight
  M5 Max warm keystroke latency in Orvlet is reported only from actual local
  benchmarks, not inferred from the model card's author-runtime figure.
- The File editor status bar shows the current completion preference (Chat model when
  following chat), or Completions off. For an active editor session it can show the
  elapsed time of the latest successful repeat completion using the same provider/model.
  This measures a warm-session request, without asserting engine cache residency.
- Selecting the chip switches a dedicated completion model back to chat. From chat,
  it uses the existing installed Wisp registration path if available. With completions
  off or Wisp absent, it opens Appearance → File editor and focuses AI completions.
  Catalog reads happen on click. This control never downloads a model or grants consent.
- Wisp uses the bounded local Qwen repo-context contract in `specs/inline-tab-completion.md`.
- The shelf derives selection from the saved Engine provider and installed model. The chip announces visible latency. Settings disclose bounded recent-file snippets for local Qwen-format requests when privacy filtering is off.
- Curated local Explore also lists **Wisp-2.1 1.5B Pro** (`philipjohnbasile/Wisp-2.1-1.5B-Pro-MLX`, Apache-2.0, `qwen2` 28L + EAGLE-3 v2 sidecar) as a zero-network entry alongside Wisp-2 0.8B (`specs/wisp-local-runtime-integration.md`).
- Pinned **Wisp-2 0.8B** cards (`WispLibraryEntry` on the Starter shelf and `WispCompletionRecommendation` in Settings → Appearance → File editor → AI completions) match strictly against the pinned Wisp-2 0.8B release (`installedWisp2Model`). Installing Wisp-2.1 alone never marks the Wisp-2 0.8B card as "On this Mac" or hides its Download button, and selecting Wisp-2 0.8B while Wisp-2.1 is also installed accurately shows "Selected for completions".
- General editor completion switching (`CompletionModelChip`) uses `installedPreferredWispModel` (also exported as `installedWispModel`), preferring installed or Model-Library-folder-mounted Wisp-2.1 checkpoints (1.5B Pro before 0.5B Fast) ahead of Wisp-2 0.8B, and formats Wisp-2.1 display labels cleanly (`Wisp-2.1 1.5B Pro` / `Wisp-2.1 0.5B Fast`) in the chip text, `aria-label`, `title`, and error toast copy.
