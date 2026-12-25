import { LLMSTER_RECIPE } from "./managed-llmster-recipe.js";
/**
 * Managed external engine installs (specs/managed-engine-installs-row-1631.md): the checked-in
 * recipe catalog of reviewed upstream revisions, the install record Main keeps, and the
 * runtime-validated requests and status shared by Main, preload and the renderer. Electron Main
 * owns installs and the engine process; nothing here performs I/O.
 */
import { z } from "zod";
import { MISTRALRS_RECIPE } from "./managed-mistralrs-recipe.js";
import type { ManagedEngineComparator } from "./managed-engine-comparators.js";
import {
  MANAGED_ENGINE_IDS,
  externalEngineConfirmSchema,
  externalEngineRequestSchema,
  managedEngineActiveTargetSchema,
  managedEngineIdSchema,
  managedEngineSetActiveRequestSchema,
  type ExternalEngineConfirm,
  type ExternalEngineCopy,
  type ExternalEngineInventory,
  type ExternalEnginePreview,
  type ExternalEngineRequest,
  type ManagedEngineActiveTarget,
  type ManagedEngineHealthCheck,
  type ManagedEngineHealthState,
  type ManagedEngineId,
  type ManagedEngineSetActiveRequest,
} from "./managed-engine-health.js";
export { MANAGED_ENGINE_COMPARATORS, type ManagedEngineComparator } from "./managed-engine-comparators.js";
export {
  MANAGED_ENGINE_IDS,
  externalEngineConfirmSchema,
  externalEngineRequestSchema,
  managedEngineActiveTargetSchema,
  managedEngineIdSchema,
  managedEngineSetActiveRequestSchema,
  type ExternalEngineConfirm,
  type ExternalEngineCopy,
  type ExternalEngineInventory,
  type ExternalEnginePreview,
  type ExternalEngineRequest,
  type ManagedEngineActiveTarget,
  type ManagedEngineHealthCheck,
  type ManagedEngineHealthState,
  type ManagedEngineId,
  type ManagedEngineSetActiveRequest,
};

export const managedEngineReleaseChannelSchema = z.enum(["stable", "preview", "nightly"]);
export type ManagedEngineReleaseChannel = z.infer<typeof managedEngineReleaseChannelSchema>;
export const managedEngineChannelRequestSchema = z.strictObject({ engine: z.string().min(1).max(64), channel: managedEngineReleaseChannelSchema });
export const managedEngineReleaseRequestSchema = z.strictObject({ engine: managedEngineIdSchema });
export const managedEngineOfficialReleaseSchema = z.strictObject({
  channel: managedEngineReleaseChannelSchema, releaseId: z.number().int().positive(),
  url: z.string().url().max(512), publishedAt: z.string().datetime(), checkedAt: z.string().datetime(),
});

const commitShaSchema = z.string().regex(/^(?:[0-9a-f]{40}|sha512-[0-9a-f]{128})$/u, "A revision is an immutable source or artifact identity.");

export interface ManagedEngineRevision {
  /** Immutable revision key: full Git SHA or explicitly prefixed artifact SHA512. */
  readonly commit: string;
  /** The upstream release tag the commit was read from (informational). */
  readonly tag: string;
  /** Official release artifact reviewed alongside this source commit. */
  readonly artifact?: { readonly url: string; readonly sha256?: string; readonly sha512?: string };
  readonly officialRelease?: z.infer<typeof managedEngineOfficialReleaseSchema>;
}

export type ManagedEngineBuildKind = "cmake-llama-server" | "python-venv" | "go-ollama" | "python-omlx" | "python-rapid" | "python-mtplx" | "release-mlx-serve" | "python-vllm-metal" | "python-sglang" | "python-mlx-lm" | "release-mistralrs" | "release-llmster";

export interface ManagedEngineRecipe {
  readonly engine: ManagedEngineId;
  readonly name: string;
  /** Public upstream repository; additional recipe downloads are disclosed in the preview. */
  readonly sourceUrl: string;
  /** Historical pins plus owner-resolved official releases and accepted retained builds. */
  readonly revisions: readonly ManagedEngineRevision[];
  readonly buildKind: ManagedEngineBuildKind;
  /** Bumped when the build steps change, so a record says which steps built it. */
  readonly recipeVersion: number;
  /** The upstream license file kept with every build. */
  readonly licenseFile: string;
  /** Loopback port the engine listens on when Orvlet starts it. */
  readonly port: number;
  /** Rough disk use of one build, shown in the preview and checked before a fetch. */
  readonly diskEstimateBytes: number;
  /** Whether Start needs a local file or model directory the user chose. */
  readonly needsModel: boolean;
  /** The provider template a started engine maps to, when the catalog has one. */
  readonly providerTemplateId?: string;
  /** Path of the engine's own browser UI on its loopback address (Open web UI). */
  readonly webUiPath: string;
  readonly description: string;
  readonly license?: { readonly id: string; readonly url: string; readonly notice: string };
  readonly platforms?: readonly string[];
  readonly minimumDarwinMajor?: number;
}

const GIB = 1024 ** 3;

/** Local installation recipes and historical release pins. Explicit checks resolve new official releases. */
export const MANAGED_ENGINE_RECIPES: readonly ManagedEngineRecipe[] = [

  {
    engine: "llama.cpp",
    name: "llama.cpp",
    sourceUrl: "https://github.com/ggml-org/llama.cpp.git",
    revisions: [
      { tag: "v0.6.0", commit: "d81235049384534c167caea52b85a694f6103d14" },
      { tag: "v0.7.0", commit: "620d2225cc436ab0b001e3200e590e3b286ef9ab" },
    ],
    buildKind: "cmake-llama-server",
    // 2: the prebuilt web UI is requested explicitly and the build runs in the real (symlink-free) path.
    recipeVersion: 2,
    licenseFile: "LICENSE",
    port: 8080,
    diskEstimateBytes: 1 * GIB,
    needsModel: true,
    providerTemplateId: "llama-cpp",
    webUiPath: "/",
    description: "llama-server built from source for Metal. It serves one GGUF model at an OpenAI-compatible address.",
  },
  {
    engine: "comfyui",
    name: "ComfyUI",
    sourceUrl: "https://github.com/Comfy-Org/ComfyUI.git",
    revisions: [
      { tag: "v0.42.0", commit: "355cd6b14c92c19ac3188fe528e47a3f21ef5178" },
      { tag: "v0.42.1", commit: "63be2f9b82ad0dac88a7ceaa28a9cf3154125a18" },
    ],
    buildKind: "python-venv",
    recipeVersion: 1,
    licenseFile: "LICENSE",
    port: 8188,
    diskEstimateBytes: 8 * GIB,
    needsModel: false,
    webUiPath: "/",
    description: "ComfyUI from source in its own Python environment. Its Python packages come from your pip index.",
  },
  {
    engine: "ollama",
    name: "Ollama",
    sourceUrl: "https://github.com/ollama/ollama.git",
    revisions: [
      { tag: "v0.11.3", commit: "4742e12c2360bd2b43aedcf6d11cefc3a048f791" },
      { tag: "v0.11.4", commit: "f2e9c9aff5f59b21a5d9a9668408732b3de01e20" },
    ],
    buildKind: "go-ollama",
    recipeVersion: 1,
    licenseFile: "LICENSE",
    port: 11435,
    diskEstimateBytes: 4 * GIB,
    needsModel: false,
    providerTemplateId: "ollama",
    webUiPath: "",
    platforms: ["darwin-arm64"],
    license: {
      id: "MIT",
      url: "https://github.com/ollama/ollama/blob/f2e9c9aff5f59b21a5d9a9668408732b3de01e20/LICENSE",
      notice: "Copyright Ollama. Engine license retained with each build. Model weights and dependencies have separate terms.",
    },
    description: "Ollama built from pinned source for Apple Silicon. Models and home data stay in Orvlet's managed folder; no models are downloaded by installation.",
  },
  {
    engine: "omlx", name: "oMLX", sourceUrl: "https://github.com/jundot/omlx.git",
    revisions: [
      { tag: "v0.7.2", commit: "23b671f64f0a64f532e38d692a6c480ea704418d" },
      { tag: "v0.7.3", commit: "9de79bc39a01c1f3fec1e849903aaf0dd5478d7a" },
    ],
    buildKind: "python-omlx", recipeVersion: 1, licenseFile: "LICENSE", port: 8022,
    diskEstimateBytes: 6 * GIB, needsModel: false, webUiPath: "", platforms: ["darwin-arm64"], minimumDarwinMajor: 24,
    license: { id: "Apache-2.0", url: "https://github.com/jundot/omlx/blob/9de79bc39a01c1f3fec1e849903aaf0dd5478d7a/LICENSE",
      notice: "Copyright oMLX contributors. Engine, Python and installed dependency notices are retained. Model weights have separate terms." },
    description: "oMLX headless server from reviewed source in a private Python environment. Apple Silicon only; no custom kernels, distributed discovery or model downloads. Model inference remains unverified.",
  },
  {
    engine: "rapid-mlx", name: "Rapid-MLX", sourceUrl: "https://github.com/raullenchai/Rapid-MLX.git",
    revisions: [
      { tag: "v1.0.3", commit: "2420894078c4414324990cf732f0a4dbd9223ba3" },
      { tag: "v1.0.4", commit: "52642bde6c59e3e8fb011560ae7c2c9886ecc870" },
    ],
    buildKind: "python-rapid", recipeVersion: 1, licenseFile: "LICENSE", port: 8023,
    diskEstimateBytes: 12 * GIB, needsModel: true, webUiPath: "", platforms: ["darwin-arm64"],
    license: { id: "Apache-2.0", url: "https://github.com/raullenchai/Rapid-MLX/blob/52642bde6c59e3e8fb011560ae7c2c9886ecc870/LICENSE",
      notice: "Rapid-MLX, Python and available dependency notices are retained. Model weights have separate terms." },
    description: "Rapid-MLX from reviewed source in a private Python environment. Uses an existing local library model; network model downloads, telemetry and version checks are disabled.",
  },
  {
    engine: "mtplx", name: "MTPLX", sourceUrl: "https://github.com/youssofal/MTPLX.git",
    revisions: [
      { tag: "v2.12.2", commit: "9882703f3105363ddc37eca9f97aa09a1d387112" },
      { tag: "v2.12.3", commit: "15c8afd88913637952a36e61c8542e7856e053d6" },
    ],
    buildKind: "python-mtplx", recipeVersion: 1, licenseFile: "LICENSE", port: 8024,
    diskEstimateBytes: 6 * GIB, needsModel: true, webUiPath: "", platforms: ["darwin-arm64"],
    license: { id: "Apache-2.0", url: "https://github.com/youssofal/MTPLX/blob/15c8afd88913637952a36e61c8542e7856e053d6/LICENSE",
      notice: "MTPLX LICENSE/NOTICE, Python and available dependency notices are retained. Model weights have separate terms." },
    description: "MTPLX from reviewed source in a private Python environment. Existing local library models, target-only AR mode, Apple-managed fans and no SSD session cache. MTP performance is not qualified by this recipe.",
  },
  {
    engine: "mlx-serve", name: "mlx-serve (native Zig)", sourceUrl: "https://github.com/ddalcu/mlx-serve.git",
    revisions: [
      { tag: "v26.11.1", commit: "ac00f9213214db94b96f1837282c1ce4ad9debc8", artifact: { url: "https://github.com/ddalcu/mlx-serve/releases/download/v26.11.1/mlx-serve-bin-macos-arm64.tar.gz", sha256: "9acaa7a21b294536c3db9f2683d85079727b4e8db725d34260020499523dc267" } },
      { tag: "v26.11.2", commit: "4e231ceebe63308cc038117d40b9f9b64bd0372e", artifact: { url: "https://github.com/ddalcu/mlx-serve/releases/download/v26.11.2/mlx-serve-bin-macos-arm64.tar.gz", sha256: "550561d8bee59c40163da5e356d107fc290544c5f5d07d5add9943571b6930b5" } },
    ],
    buildKind: "release-mlx-serve", recipeVersion: 1, licenseFile: "LICENSE", port: 8025,
    diskEstimateBytes: 2 * GIB, needsModel: true, webUiPath: "", platforms: ["darwin-arm64"], minimumDarwinMajor: 25,
    license: { id: "MIT + bundled dependency terms", url: "https://github.com/ddalcu/mlx-serve/blob/4e231ceebe63308cc038117d40b9f9b64bd0372e/LICENSE",
      notice: "Native code is MIT. Apache-2.0/BSD/MIT dependency notices and license texts are retained. Models have separate terms." },
    description: "Official native Zig CLI release, SHA-256 verified against reviewed source/release pins. Private loopback server using an installed local library model; no Python, model downloads, plugins or LAN discovery.",
  },
  {
    engine: "vllm-metal", name: "vLLM Metal", sourceUrl: "https://github.com/vllm-project/vllm-metal.git",
    revisions: [
      { tag: "v0.33.0", commit: "9c86a7b4ce08d02d01fa10ac7fcb73123f49113b", artifact: { url: "https://github.com/vllm-project/vllm-metal/releases/download/v0.33.0/vllm_metal-0.33.0-cp312-cp312-macosx_15_0_arm64.whl", sha256: "fcf2224250976412a3a8304ec6f48525060f6d30a38c1afad0a97844e03c8dd0" } },
      { tag: "v0.33.0.dev20261117025906", commit: "f9f2394fbdc24488c1c5659b36d19baf53d6023f", artifact: { url: "https://github.com/vllm-project/vllm-metal/releases/download/v0.33.0.dev20261117025906/vllm_metal-0.33.0.dev20261117025906-cp312-cp312-macosx_15_0_arm64.whl", sha256: "7efc39e278c556dc68ea5d4c7d31d5d266ad653051a46214a4c83d9cdb9644c7" } },
    ],
    buildKind: "python-vllm-metal", recipeVersion: 1, licenseFile: "LICENSE", port: 8026, diskEstimateBytes: 12 * GIB,
    needsModel: true, webUiPath: "", platforms: ["darwin-arm64"], minimumDarwinMajor: 24,
    license: { id: "Apache-2.0", url: "https://github.com/vllm-project/vllm-metal/blob/9c86a7b4ce08d02d01fa10ac7fcb73123f49113b/LICENSE", notice: "vLLM, Metal plugin, Python and dependency notices are retained; models have separate terms." },
    description: "Paired official vLLM CPU and Metal wheels in private Python 3.12. Explicit stable/development revisions; uses an installed local library model, offline sandbox and owned loopback server.",
  },
  {
    engine: "sglang", name: "SGLang", sourceUrl: "https://github.com/sgl-project/sglang.git",
    revisions: [
      { tag: "v0.5.22", commit: "baa9befa381511cd4d56f83980951e5a45fffc6d" },
      { tag: "v0.5.23", commit: "297e54fd105e974cdf401e5b4d20253a22c16f90" },
    ],
    buildKind: "python-sglang", recipeVersion: 1, licenseFile: "LICENSE", port: 8027, diskEstimateBytes: 12 * GIB,
    needsModel: true, webUiPath: "", platforms: ["darwin-arm64"], minimumDarwinMajor: 23,
    license: { id: "Apache-2.0", url: "https://github.com/sgl-project/sglang/blob/297e54fd105e974cdf401e5b4d20253a22c16f90/LICENSE", notice: "SGLang, Python and available dependency notices are retained. Models have separate terms." },
    description: "Reviewed SGLang Apple MLX source in private Python 3.12. Existing local library model, offline sandbox and owned loopback server; optional Rust/Metal kernels and diffusion extras omitted.",
  },
  {
    engine: "mlx-lm", name: "MLX LM", sourceUrl: "https://github.com/ml-explore/mlx-lm.git",
    revisions: [{"tag": "v0.32.1", "commit": "5f3c79d6bb1864a85d5343818192bd061b161e3a", "artifact": {"url": "https://files.pythonhosted.org/packages/ac/68/6333ecba60e36829f4e55ed1abd7eff39f491fc93e68b02985507e94b7e9/mlx_lm-0.32.1-py3-none-any.whl", "sha256": "0b2dddbe3d4b9678aad3c18fec6ba20d25084497fe0aa67f3fee6abd156ee059"}}, {"tag": "v0.32.2", "commit": "93e6d4a6447b3080861985947f0820e76fcb957d", "artifact": {"url": "https://files.pythonhosted.org/packages/d1/4f/000eefdeb41388782b47e7f39904cf2d9e7e49a60df5e172097c358dba8e/mlx_lm-0.32.2-py3-none-any.whl", "sha256": "5c0991248cfff5872503d74f466d2532dd8cb7fb3670cb9be7a06d7305dadc04"}}],
    buildKind: "python-mlx-lm", recipeVersion: 1, licenseFile: "LICENSE", port: 8028,
    diskEstimateBytes: 3 * GIB, needsModel: true, webUiPath: "", platforms: ["darwin-arm64"], minimumDarwinMajor: 23,
    license: { id: "MIT", url: "https://github.com/ml-explore/mlx-lm/blob/93e6d4a6447b3080861985947f0820e76fcb957d/LICENSE", notice: "Copyright Apple Inc. MLX LM, Python and available dependency notices are retained. Models have separate terms." },
    description: "Official MLX LM distribution in private Python 3.12. Existing local library model, loopback server and offline/model-write sandbox. External installations are preserved.",
  },
  MISTRALRS_RECIPE,
  LLMSTER_RECIPE,
];

export interface ManagedEngineCompatibility {
  readonly state: "supported" | "unsupported";
  readonly reason: string;
}

/** Recipe support is distinct from real-model qualification. */
export function managedEngineCompatibility(recipe: ManagedEngineRecipe, platform: string, arch: string, kernelRelease?: string): ManagedEngineCompatibility {
  const host = `${platform}-${arch}`;
  if (platform === "darwin" && recipe.minimumDarwinMajor && kernelRelease !== undefined
    && Number(kernelRelease.split(".")[0]) < recipe.minimumDarwinMajor) {
    return { state: "unsupported", reason: `${recipe.name} requires macOS 15.0 or later. This Mac has an older kernel (${kernelRelease}).` };
  }
  return recipe.platforms && !recipe.platforms.includes(host)
    ? { state: "unsupported", reason: `No reviewed ${recipe.name} installation recipe for ${host}. Supported: ${recipe.platforms.join(", ")}.` }
    : { state: "supported", reason: "Reviewed installation recipe. Model compatibility and inference remain unverified until tested." };
}

export function managedEngineRecipe(engine: ManagedEngineId): ManagedEngineRecipe {
  const recipe = MANAGED_ENGINE_RECIPES.find((entry) => entry.engine === engine);
  if (!recipe) throw new Error(`Unknown managed engine ${engine}.`);
  return recipe;
}

/** The catalog revision with this commit, or undefined: Main installs nothing else. */
export function findManagedEngineRevision(engine: ManagedEngineId, commit: string): ManagedEngineRevision | undefined {
  return managedEngineRecipe(engine).revisions.find((revision) => revision.commit === commit);
}

export function shortCommit(commit: string): string {
  return commit.slice(0, 9);
}

/* ---------------------------------------------------------------- record */

export const managedEngineBuildSchema = z.strictObject({
  revision: commitShaSchema,
  tag: z.string().min(1).max(96),
  officialRelease: managedEngineOfficialReleaseSchema.optional(),
  artifact: z.strictObject({url:z.string().url().max(1024),sha256:z.string().regex(/^[0-9a-f]{64}$/u).optional(),sha512:z.string().regex(/^[0-9a-f]{128}$/u).optional()}).optional(),
  recipeVersion: z.number().int().positive(),
  installPath: z.string().startsWith("/"),
  executablePath: z.string().startsWith("/"),
  llmsterHome: z.string().startsWith("/").optional(), daemonVersion: z.string().min(1).max(96).optional(),
  treeSha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  executableSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  sourceUrl: z.string().url(),
  builtAt: z.string().datetime(),
  /** Devices the build reported (llama.cpp `--list-devices`), for the Metal check. */
  buildDevices: z.array(z.string().max(200)).max(16),
});
export type ManagedEngineBuild = z.infer<typeof managedEngineBuildSchema>;

export const managedEngineRecordSchema = z.strictObject({
  version: z.literal(1),
  engine: managedEngineIdSchema,
  removalPending: z.literal(true).optional(),
  current: managedEngineBuildSchema.optional(),
  previous: managedEngineBuildSchema.optional(),
  /** The user-selected GGUF file or validated local model directory. */
  modelPath: z.string().startsWith("/").optional(),
  updatedAt: z.string().datetime(),
});
export type ManagedEngineRecord = z.infer<typeof managedEngineRecordSchema>;

/** The marker a build folder holds until its install finished. */
export const MANAGED_ENGINE_INCOMPLETE_MARKER = ".orvlet-incomplete";

/* ---------------------------------------------------------------- requests */

export const managedEngineRequestSchema = z.strictObject({ engine: managedEngineIdSchema });
export type ManagedEngineRequest = z.infer<typeof managedEngineRequestSchema>;

export const managedEngineRevisionRequestSchema = z.strictObject({
  engine: managedEngineIdSchema,
  revision: commitShaSchema,
  channel: managedEngineReleaseChannelSchema.optional(),
});
export type ManagedEngineRevisionRequest = z.infer<typeof managedEngineRevisionRequestSchema>;

/* ---------------------------------------------------------------- status */

export interface ManagedEngineCommandPreview {
  readonly label: string;
  /** The command as it will run (absolute executable where one was found, placeholders otherwise). */
  readonly argv: readonly string[];
  /** Whether this step uses the network. */
  readonly network: boolean;
}

export interface ManagedEngineTool {
  readonly name: string;
  readonly path?: string;
  readonly version?: string;
  readonly problem?: string;
}

export interface ManagedEngineInstallPreview {
  readonly engine: ManagedEngineId;
  readonly name: string;
  readonly revision: ManagedEngineRevision;
  readonly sourceUrl: string;
  readonly installPath: string;
  /** `install`, `update` (fetch and build a newer or older catalog revision) or `swap` (it is the previous build). */
  readonly kind: "install" | "update" | "swap";
  readonly steps: readonly ManagedEngineCommandPreview[];
  readonly tools: readonly ManagedEngineTool[];
  readonly diskEstimateBytes: number;
  readonly freeBytes?: number;
  /** Installs of the same engine Orvlet did not make; they are listed, never changed. */
  readonly untouchedInstalls: readonly string[];
  /** Why Install is not possible now (missing tool, Work offline, disk); empty when it is. */
  readonly blockers: readonly string[];
  readonly notes: readonly string[];
  readonly compatibility?: ManagedEngineCompatibility;
  readonly license?: ManagedEngineRecipe["license"];
}

export type ManagedEngineOperationKind = "install" | "update" | "rollback" | "swap" | "remove";

export interface ManagedEngineOperation {
  readonly kind: ManagedEngineOperationKind;
  readonly revision: string;
  readonly tag: string;
  readonly step: string;
  readonly stepIndex: number;
  readonly stepCount: number;
  /** Every step's label in order, so the row can list the whole plan with its progress. */
  readonly steps?: readonly string[];
  readonly startedAt: string;
}

export type ManagedEngineServerState = "stopped" | "starting" | "running" | "stopping" | "failed";

export interface ManagedEngineStatus {
  /** Manager admission only; the broker owns the child and its signals. */
  readonly enrolledLaunchActive?: boolean;
  readonly removalPending?: boolean;
  readonly engine: ManagedEngineId;
  readonly name: string;
  readonly description: string;
  readonly sourceUrl: string;
  readonly revisions: readonly ManagedEngineRevision[];
  readonly current?: ManagedEngineBuild;
  readonly previous?: ManagedEngineBuild;
  /** The newest catalog revision newer than `current`, when there is one. */
  readonly updateAvailable?: ManagedEngineRevision;
  readonly modelPath?: string;
  readonly needsModel: boolean;
  readonly operation?: ManagedEngineOperation;
  readonly server: {
    readonly state: ManagedEngineServerState;
    readonly baseUrl: string;
    readonly pid?: number;
    readonly startedAt?: string;
    /** Which build (commit) the running server is. */
    readonly revision?: string;
  };
  /** The managed start command (absolute executable first), offered for memory-lease enrolment. */
  readonly startCommand?: readonly string[];
  readonly providerTemplateId?: string;
  /** The last failure of an operation or the server, in plain English. */
  readonly message?: string;
  /** Last output lines, kept only after a failure; URL credentials hidden. */
  readonly logTail?: readonly string[];
  /** The failed operation's complete output was kept in a local log file (Show full log). */
  readonly hasLog?: boolean;
  /** The record could not be read; it is left in place. */
  readonly recordDamaged?: boolean;
  /** Most recent explicit health and version inspection result (never background-polled). */
  readonly health?: ManagedEngineHealthCheck;
  readonly compatibility?: ManagedEngineCompatibility;
  readonly license?: ManagedEngineRecipe["license"];
}

export interface ManagedEngineReleaseCheck {
  readonly state: "unchecked" | "checking" | "checked" | "offline" | "unknown" | "error" | "rate-limited" | "bundled" | "no-release";
  readonly checkedAt?: string;
  readonly retryAfter?: string;
  readonly message: string;
  readonly latest?: { readonly tag: string; readonly commit?: string; readonly url: string; readonly publishedAt?: string; readonly releaseId?: number; readonly artifacts?: readonly {readonly url:string;readonly sha256:string}[] };
  readonly resolvedRevision?: ManagedEngineRevision;
  readonly publishedChannels?: readonly ManagedEngineReleaseChannel[];
}
export interface ManagedEngineUpdateRow extends ManagedEngineReleaseCheck {
  readonly id: string;
  readonly name: string;
  readonly channel?: ManagedEngineReleaseChannel;
  readonly management: "managed" | "not-installed" | "not-managed" | "bundled";
  readonly installed?: { readonly tag: string; readonly commit: string };
  readonly comparison?: "current" | "newer" | "ahead" | "unknown";
  readonly externalPaths: readonly string[];
}
export interface ManagedEngineUpdateStatus {
  readonly external?:ExternalEngineInventory;
  readonly revision: number;
  readonly checking: boolean;
  readonly nextCheckAt?: string;
  readonly rows: readonly ManagedEngineUpdateRow[];
}

export interface ManagedEnginesStatus {
  /** Persisted active local inference engine target; defaults to "orvlet-engine". */
  readonly activeEngine?: ManagedEngineActiveTarget;
  readonly updates?: ManagedEngineUpdateStatus;
  /** Discovery only; these entries cannot be sent to executable-engine handlers. */
  readonly reviewedComparators?: readonly ManagedEngineComparator[];
  readonly engines: readonly ManagedEngineStatus[];
}

/** Hides the user name and password of every URL in a line. */
export function redactManagedEngineLine(line: string): string {
  return line.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@"]+@/giu, "$1***@");
}

/** Whether a build's reported devices include a Metal device (llama.cpp prints `MTL0: Apple M…`). */
export function managedEngineHasMetalDevice(devices: readonly string[]): boolean {
  return devices.some((device) => /^MTL\d+\s*:/u.test(device.trim()) || /\bMetal\b/u.test(device));
}

/** Parses llama.cpp `--list-devices` output into device lines. */
export function parseLlamaListDevices(output: string): string[] {
  const lines = output.split(/\r?\n/u);
  const start = lines.findIndex((line) => line.trim().startsWith("Available devices"));
  if (start === -1) return [];
  return lines
    .slice(start + 1)
    .map((line) => line.trim())
    .filter((line) => /^[A-Za-z][\w-]*\d*\s*:/u.test(line))
    .slice(0, 16)
    .map((line) => line.slice(0, 200));
}
