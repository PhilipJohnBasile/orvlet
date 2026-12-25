export const LTX_CHECKPOINT_ID = "Lightricks/LTX-Video";
export const LTX_MPS_BACKEND = "diffusers-torch-mps-lora";

export const TEMPORAL_ADAPTER_REFERENCE_ROUTE = {
  checkpointId: "orvlet/reference-temporal-denoiser-v1",
  backend: "mlx-metal-lora",
} as const;

/** Known temporal adapter routes (row 1560). A checkpoint or backend not listed here is refused, never guessed. */
export interface TemporalExternalRequirements {
  readonly summary: string;
  readonly requires: readonly string[];
  readonly notOnThisMac: readonly string[];
  readonly figuresAreUnverified: true;
}

/** The exact public checkpoint a route trains. Weights are never downloaded by Orvlet; the user supplies the directory. */
export interface TemporalCheckpointPin {
  /** Hugging Face commit the local copy must come from (recorded in the directory's cache metadata). */
  readonly revision: string;
  /** Default folder name inside the model library. */
  readonly directoryName: string;
  /** SHA-256 of `transformer/diffusion_pytorch_model.safetensors`; the worker refuses any other file. */
  readonly transformerSha256: string;
  readonly transformerBytes: number;
  /** Every file the route reads, relative to the checkpoint directory; the worker refuses any file whose SHA-256 differs. */
  readonly files: readonly { readonly path: string; readonly sha256: string }[];
  /** Repository files the route reads, with their total size, for the resource display. */
  readonly totalBytes: number;
}

export interface TemporalRouteDefinition {
  readonly checkpointId: string;
  readonly backend: string;
  readonly label: string;
  readonly status: "qualified" | "external-only" | "unqualified-on-mac";
  readonly platforms: readonly { readonly os: "darwin" | "linux" | "win32"; readonly arch: "arm64" | "x64" }[];
  readonly targets: readonly ("local" | "external")[];
  readonly container: string;
  readonly frameRule: { readonly kind: "range"; readonly min: number; readonly max: number } | { readonly kind: "eight-n-plus-one"; readonly max: number };
  readonly fps: number | null;
  readonly resolution: { readonly width: number; readonly height: number; readonly multipleOf: number };
  /**
   * `conditioned` audio is a model input (reference route). `alignment-record` audio is decoded from the
   * container, checked against the video and retained, but the checkpoint has no audio encoder.
   */
  readonly audio: { readonly required: boolean; readonly sampleRate: number; readonly use: "conditioned" | "alignment-record" } | null;
  /** Which worker runs a qualified route; `none` for refused and external-only routes. */
  readonly worker: "reference-mlx" | "ltx-torch-mps" | "none";
  readonly captionRequired?: boolean;
  readonly checkpoint?: TemporalCheckpointPin;
  readonly encoders: { readonly video: string; readonly audio: string | null; readonly text: string | null };
  readonly limits: { readonly maxRank: number; readonly maxSteps: number; readonly maxBatch: number; readonly maxClips: number; readonly maxLatentTokens?: number };
  readonly external?: TemporalExternalRequirements;
}

/** The only entries Orvlet knows. A checkpoint or backend not listed here is refused, never guessed. */
export const TEMPORAL_ROUTES: readonly TemporalRouteDefinition[] = [
  {
    ...TEMPORAL_ADAPTER_REFERENCE_ROUTE,
    label: "Orvlet reference temporal denoiser (MLX, LoRA on temporal attention)",
    status: "qualified",
    platforms: [{ os: "darwin", arch: "arm64" }],
    targets: ["local"],
    container: "npz-raw-v1",
    frameRule: { kind: "range", min: 4, max: 16 },
    fps: null,
    resolution: { width: 8, height: 8, multipleOf: 1 },
    audio: { required: true, sampleRate: 800, use: "conditioned" },
    worker: "reference-mlx",
    encoders: { video: "orvlet-raw-latent-v1", audio: "orvlet-frame-aligned-audio-features-v1", text: null },
    limits: { maxRank: 16, maxSteps: 5_000, maxBatch: 32, maxClips: 256 },
  },
  {
    checkpointId: "Lightricks/LTX-Video",
    backend: "diffusers-torch-cuda-lora",
    label: "LTX-Video LoRA with Diffusers and PyTorch CUDA",
    status: "external-only",
    platforms: [{ os: "linux", arch: "x64" }],
    targets: ["external"],
    container: "mp4-h264",
    // LTX-Video's VAE compresses time by 8, so clips use 8n+1 frames; space is divisible by 32.
    frameRule: { kind: "eight-n-plus-one", max: 257 },
    fps: null,
    resolution: { width: 704, height: 480, multipleOf: 32 },
    audio: null,
    worker: "none",
    encoders: { video: "ltx-video-vae", audio: null, text: "t5-xxl" },
    limits: { maxRank: 128, maxSteps: 100_000, maxBatch: 8, maxClips: 5_000 },
    external: {
      summary: "Train on your own NVIDIA CUDA machine or rented CUDA host, then bring only the adapter file back.",
      requires: [
        "A Linux x86-64 host with an NVIDIA GPU and a matching CUDA driver.",
        "PyTorch with CUDA, Diffusers and PEFT installed there; Orvlet installs none of them.",
        "Local copies of the LTX-Video weights, the matching VAE and the T5 text encoder.",
      ],
      notOnThisMac: [
        "CUDA-only kernels and bitsandbytes optimizers do not run on Metal; Orvlet does not translate them.",
        "No Mac training route is qualified for this checkpoint.",
      ],
      figuresAreUnverified: true,
    },
  },
  {
    checkpointId: "Lightricks/LTX-Video",
    backend: "mlx-metal-lora",
    label: "LTX-Video LoRA on Apple Metal (MLX)",
    status: "unqualified-on-mac",
    platforms: [{ os: "darwin", arch: "arm64" }],
    targets: ["local"],
    container: "mp4-h264",
    frameRule: { kind: "eight-n-plus-one", max: 257 },
    fps: null,
    resolution: { width: 704, height: 480, multipleOf: 32 },
    audio: null,
    worker: "none",
    encoders: { video: "ltx-video-vae", audio: null, text: "t5-xxl" },
    limits: { maxRank: 0, maxSteps: 0, maxBatch: 0, maxClips: 0 },
  },
  {
    checkpointId: LTX_CHECKPOINT_ID,
    backend: LTX_MPS_BACKEND,
    label: "LTX-Video 0.9.1 LoRA with PyTorch on Apple Metal (MPS)",
    status: "qualified",
    platforms: [{ os: "darwin", arch: "arm64" }],
    targets: ["local"],
    container: "mp4-h264",
    // The VAE compresses time by 8 (8n+1 frames) and space by 32. Small clips only: the route was qualified at 192x128.
    frameRule: { kind: "eight-n-plus-one", max: 49 },
    fps: null,
    resolution: { width: 192, height: 128, multipleOf: 32 },
    // The checkpoint has no audio encoder: audio is decoded from the container, checked against the frames and retained.
    audio: { required: false, sampleRate: 48_000, use: "alignment-record" },
    worker: "ltx-torch-mps",
    captionRequired: true,
    checkpoint: {
      revision: "0dfb9a9b26f48256bbafc4e9fa337445ff76dc1c",
      directoryName: "Lightricks--LTX-Video-0.9.1",
      transformerSha256: "75e214999dbee61d5b8dd3d865dd4927c501f71510ab4efe612db1b50f96b973",
      transformerBytes: 3_846_852_608,
      files: [
        { path: "transformer/config.json", sha256: "ce265f6df6494b12121082ce148b2c580f8840921614768fdc1fc921a29685a2" },
        { path: "transformer/diffusion_pytorch_model.safetensors", sha256: "75e214999dbee61d5b8dd3d865dd4927c501f71510ab4efe612db1b50f96b973" },
        { path: "vae/config.json", sha256: "6fde3de5514a35c03ea85043cbd41c113f0c4c690de872d580903da5d0b71d6c" },
        { path: "vae/diffusion_pytorch_model.safetensors", sha256: "5bca010c23fcec8728ef585f843afe6b7292d8632f2463f70fd2263641acc504" },
        { path: "text_encoder/config.json", sha256: "0f6c83e8eeab10c1510bcb1c991287000b6448e1cc56362b322ed72fc12e38c4" },
        { path: "text_encoder/model.safetensors.index.json", sha256: "a545bb25dc0f423d84be7b577311bba8bb7c6931f1eefcea65fc8b0a61a60a76" },
        { path: "text_encoder/model-00001-of-00004.safetensors", sha256: "7a68b2c8c080696a10109612a649bc69330991ecfea65930ccfdfbdb011f2686" },
        { path: "text_encoder/model-00002-of-00004.safetensors", sha256: "b8ed6556d7507e38af5b428c605fb2a6f2bdb7e80bd481308b865f7a40c551ca" },
        { path: "text_encoder/model-00003-of-00004.safetensors", sha256: "c831635f83041f83faf0024b39c6ecb21b45d70dd38a63ea5bac6c7c6e5e558c" },
        { path: "text_encoder/model-00004-of-00004.safetensors", sha256: "02a5f2d69205be92ad48fe5d712d38c2ff55627969116aeffc58bd75a28da468" },
        { path: "tokenizer/spiece.model", sha256: "d60acb128cf7b7f2536e8f38a5b18a05535c9e14c7a355904270e15b0945ea86" },
        { path: "tokenizer/tokenizer_config.json", sha256: "1b34a8ab54163b0702e2de51171caaf55c20d30168fb960c791175f397c2dd43" },
        { path: "tokenizer/added_tokens.json", sha256: "ea5a91a3234f66ea642c8e672d67f0f493759a9bee6910ae304ea9b9492118b5" },
        { path: "tokenizer/special_tokens_map.json", sha256: "7a1985a994c41886db38c719d2a3d2f40606663cc19d7c5d6a85d349320e06d2" },
        { path: "scheduler/scheduler_config.json", sha256: "0d503b71d876d655cae8df4aa3d6607cd339fc35c68ac29c3e39b0d491a8f8d2" },
        { path: "model_index.json", sha256: "14d1974241a29026f6dea7bb7e1f89e35b58abc25a994ce3a903f33fa75e75d8" },
      ],
      totalBytes: 24_766_992_372,
    },
    encoders: { video: "ltx-video-vae", audio: null, text: "t5-xxl" },
    limits: { maxRank: 32, maxSteps: 2_000, maxBatch: 4, maxClips: 64, maxLatentTokens: 512 },
  },
];
