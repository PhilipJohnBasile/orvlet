// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The fast / deep / comparison local model trio (ledger row 2616; specs/model-trio.md). Pure facts and
// rules: which build serves each role, which of them this Mac has or still needs, and the agent profile
// each role gets. Nothing here reads the machine, the network or the disk.

const GIB = 1024 * 1024 * 1024;

export type ModelTrioRoleId = "fast" | "deep" | "comparison";

export interface ModelTrioRole {
  readonly role: ModelTrioRoleId;
  readonly label: string;
  /** Name of the custom agent profile (`custom:<profileName>`); picked per task in the composer. */
  readonly profileName: string;
  readonly avatar: string;
  /** Hugging Face repository; its Models-folder name is the repository with `/` replaced by `--`. */
  readonly repository: string;
  readonly format: "mlx";
  /** The quantization Orvlet recommends for this role. */
  readonly quant: string;
  readonly license: string;
  /** Approximate bytes of the recommended build (third-party figure; the download checks the real size). */
  readonly approxBytes: number;
  /** Unified memory below which the role is not offered on this Mac. */
  readonly minUnifiedMemoryBytes: number;
  readonly runtime: "orvlet-engine";
  readonly description: string;
  readonly instructions: string;
}

export const MODEL_TRIO_ROLES: readonly ModelTrioRole[] = [
  {
    role: "fast",
    label: "Fast",
    profileName: "Fast",
    avatar: "F",
    repository: "RecursiveSI/flint-int4",
    format: "mlx",
    quant: "MLX int4",
    license: "Apache-2.0",
    approxBytes: 22_579_862_154,
    minUnifiedMemoryBytes: 48 * GIB,
    runtime: "orvlet-engine",
    description: "Recursive Flint for quick coding iterations.",
    instructions: "You are the fast model: answer directly, keep edits small and prefer quick iterations.",
  },
  {
    role: "deep",
    label: "Deep",
    profileName: "Deep",
    avatar: "D",
    repository: "mlx-community/Qwen3.8-Flash-Next-4bit",
    format: "mlx",
    quant: "MLX 4-bit",
    license: "Qwen licence",
    approxBytes: 111.5 * GIB,
    minUnifiedMemoryBytes: 128 * GIB,
    runtime: "orvlet-engine",
    description: "Qwen3.8-Flash-Next for hard, long agentic tasks.",
    instructions: "You are the deep model: plan carefully, work through hard multi-step tasks and verify your results.",
  },
  {
    role: "comparison",
    label: "Comparison",
    profileName: "Comparison",
    avatar: "C",
    repository: "Nanbeige/Nanbeige4.3-33B-4bit",
    format: "mlx",
    quant: "MLX 4-bit",
    license: "Apache-2.0",
    approxBytes: 17 * GIB,
    minUnifiedMemoryBytes: 32 * GIB,
    runtime: "orvlet-engine",
    description: "Nanbeige4.3-33B as an independent second opinion.",
    instructions: "You are the comparison model: give your own independent answer, without assuming another model is right.",
  },
];

/** The Models-folder name the engine gives a Hugging Face repository. */
export function modelTrioFolderName(repository: string): string {
  return repository.replace("/", "--");
}

/** The engine model id of a build in the managed Models folder. */
export function modelTrioEngineModelId(repository: string): string {
  return `orvlet/${modelTrioFolderName(repository)}`;
}

export type ModelTrioRoleState =
  | "ready" // on this Mac: the profile can be written
  | "downloading" // a download is queued, running or paused
  | "missing" // not on this Mac: the action starts the download
  | "unavailable"; // this Mac cannot run it

export interface ModelTrioRolePlan {
  readonly role: ModelTrioRole;
  readonly state: ModelTrioRoleState;
  readonly reason?: string;
  /** The engine model id the Library lists for the build when it is on this Mac (`ready`). */
  readonly modelId?: string;
}

export interface ModelTrioInputs {
  /** Engine model ids the Library lists on this Mac. */
  readonly modelIds: readonly string[];
  /** Repositories with a download that is not completed or cancelled. */
  readonly downloadingRepositories: readonly string[];
  readonly memoryTotalBytes: number | undefined;
}

function gibLabel(bytes: number): string {
  const gib = bytes / GIB;
  return `${Number.isInteger(gib) ? gib : gib.toFixed(1)} GB`;
}

/** The Library's id for the build: the managed Models folder (`orvlet/<folder>`) or a library root (`library/<root>/<folder>`). */
function findBuild(modelIds: readonly string[], repository: string): string | undefined {
  const id = modelTrioEngineModelId(repository);
  const folder = modelTrioFolderName(repository);
  return modelIds.find(
    (candidate) =>
      candidate === id || candidate.startsWith(`${id}/`) || candidate.startsWith(`${id}--`) ||
      (candidate.startsWith("library/") && candidate.endsWith(`/${folder}`)),
  );
}

/** What the one action will do for each role. A build already on this Mac is never offered again. */
export function planModelTrio(inputs: ModelTrioInputs): readonly ModelTrioRolePlan[] {
  return MODEL_TRIO_ROLES.map((role): ModelTrioRolePlan => {
    const modelId = findBuild(inputs.modelIds, role.repository);
    if (modelId) return { role, state: "ready", modelId };
    if (inputs.downloadingRepositories.includes(role.repository)) return { role, state: "downloading" };
    const memory = inputs.memoryTotalBytes;
    if (memory === undefined || !Number.isFinite(memory) || memory <= 0) {
      return { role, state: "unavailable", reason: "This Mac's memory could not be read." };
    }
    // Mac memory is sold in round sizes; allow the small gap between marketed and reported bytes.
    if (memory < role.minUnifiedMemoryBytes - 0.5 * GIB) {
      return {
        role,
        state: "unavailable",
        reason: `${role.label} needs at least ${gibLabel(role.minUnifiedMemoryBytes)} of unified memory; this Mac has ${gibLabel(memory)}.`,
      };
    }
    return { role, state: "missing" };
  });
}

/** The agent profile written for a role whose build is on this Mac. */
export function modelTrioProfileConfig(role: ModelTrioRole, providerId: string, modelId: string = modelTrioEngineModelId(role.repository)) {
  return {
    name: role.profileName,
    avatar: role.avatar,
    description: role.description,
    systemPrompt: role.instructions,
    modelSelection: { providerId, modelId },
  } as const;
}

export interface ModelTrioDownloadRequest {
  readonly source: "huggingface";
  readonly repository: string;
  readonly format: "mlx";
}

export function modelTrioDownloadRequest(role: ModelTrioRole): ModelTrioDownloadRequest {
  return { source: "huggingface", repository: role.repository, format: role.format };
}
