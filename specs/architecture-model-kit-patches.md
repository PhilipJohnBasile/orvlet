# Architecture Model Kit Patches Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.
>
> The engine-level part, per-architecture load patches applied when the Orvlet Engine loads an MLX
> model, is implemented separately and specified in `specs/orvlet-engine-architecture-model-patches.md`
> (verified on real models for row 685). That spec does not build this document's service, dialog,
> quick pick, RoPE, KV-quantization or reasoning-delimiter rules.

## Overview

The Architecture Model Kit Patches service provides a comprehensive suite of architecture-specific adaptation rules, runtime patches, and topology overrides for leading open-weights model families (Llama 3/3.2, Qwen 2.5, DeepSeek V2/V3, Gemma 2, MiniCPM, Mistral/Mixtral, and Phi 3/4). In conformance with Orvlet's standalone desktop workbench principles, all architecture detection, RoPE base tuning, KV cache quantization strategies, and reasoning token conventions are resolved deterministically on-device.

## Key Capabilities

1. **Model Family Detection & Manifest**:
   - Classifies loaded model artifacts by architecture family (`ModelArchitectureFamily`: `llama`, `qwen`, `deepseek`, `gemma`, `minicpm`, `mistral`, `phi`, `command-r`).
   - Maps architecture-specific tensor layout quirks and head dimension alignments.

2. **Patch & Compatibility Rules**:
   - **RoPE Base & Frequency Scaling**: Applies custom rotary position scaling rules for extended context windows (e.g., Yarn, dynamic NTK).
   - **Quantized-KV Adaptation**: Sets architecture-safe quantization modes (e.g., 4-bit vs 8-bit KV caches, avoiding numerical divergence on Gemma/MiniCPM).
   - **Reasoning Delimiter Normalization**: Adapts thinking tokens (`<think>`, `[THINK]`, `<reasoning>`) per architecture.

3. **Active Patch Inspection & Verification**:
   - Inspects applied patch profiles for active models and allows toggling experimental architecture optimizations.

## Architecture

```
+-------------------------------------------------------------+
|                     Orvlet Workbench                        |
|                                                             |
|  +--------------------------------+  +-------------------+  |
|  | ArchitectureModelPatchesDialog |  | Quick Pick        |  |
|  +---------------+----------------+  +---------+---------+  |
|                  |                             |            |
|  +---------------v-----------------------------v---------+  |
|  | ArchitectureModelPatchesService (Patch Manager)       |  |
|  +---------------+-----------------------------+---------+  |
|                  |                             |            |
|  +---------------v------------+  +-------------v---------+  |
|  | Family Detector            |  | Topology Rule Engine  |  |
|  +----------------------------+  +-----------------------+  |
+-------------------------------------------------------------+
```

## Security & Privacy

- All patch evaluations run locally against model metadata without remote requests.
