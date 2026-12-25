# Advanced Model Inference & Hardware Profiler Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Purpose & Scope
Orvlet integrates deep on-device model acceleration for Apple Silicon and local inference runtimes:
1. **Quantization Matrix**: Side-by-side comparison of memory requirements, perplexity scores, and token generation speeds across quants (BF16, Q8_0, Q4_K_M, FP8, INT4).
2. **Generation Sampling Presets**: Per-model switching of temperature, Top-P, Min-P, Top-K, Repetition Penalty, and DRY sampling parameters.
3. **Speculative Decoding & Flash Attention**: Draft-model speculation verification yielding 2-3x speedups on M-series chips with Metal FlashAttention kernels.
4. **Unified Memory & ANE Offloading**: Intelligent split allocation of unified RAM between CPU, GPU, and Apple Neural Engine (ANE) with bandwidth monitoring.
5. **LoRA Adapter Hot-Swapping**: Dynamic attachment and detachment of fine-tuned LoRA weights on active base models without reloading.
6. **Local Streaming Endpoints**: OpenAI-compatible `/v1/chat/completions` HTTP endpoints with priority queueing.
7. **WhisperKit & Multimodal Audio/Vision Pipeline**: Real-time voice activity detection, streaming Whisper transcription, and interleaved VLM image processing.

## Architecture
- **Data Models**: `@orvlet/shared/advancedModelInference.ts`.
- **Service Layer**: `AdvancedModelInferenceService` (`packages/services/src/models/advancedModelInferenceService.ts`).
- **UI Surface**: `AdvancedModelInferenceInspector` (`packages/ui/src/models/AdvancedModelInferenceInspector.tsx`).
