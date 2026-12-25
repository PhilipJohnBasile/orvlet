/**
 * Active inference engine routing and explicit health/version inspection types
 * (specs/in-app-inference-engine-lifecycle-row-3249.md). Re-exported by managed-engine-installs.ts.
 */
import { z } from "zod";

export const MANAGED_ENGINE_IDS = [
  "llama.cpp",
  "comfyui",
  "ollama",
  "omlx",
  "rapid-mlx",
  "mtplx",
  "mlx-serve",
  "vllm-metal",
  "sglang",
  "mlx-lm",
  "mistralrs",
  "lmstudio-llmster",
] as const;
export const managedEngineIdSchema = z.enum(MANAGED_ENGINE_IDS);
export type ManagedEngineId = z.infer<typeof managedEngineIdSchema>;

/** Active local inference engine routing target: bundled Orvlet Engine or a managed engine. */
export const managedEngineActiveTargetSchema = z.union([z.literal("orvlet-engine"), managedEngineIdSchema]);
export type ManagedEngineActiveTarget = z.infer<typeof managedEngineActiveTargetSchema>;
export const managedEngineSetActiveRequestSchema = z.strictObject({ engine: managedEngineActiveTargetSchema });
export type ManagedEngineSetActiveRequest = z.infer<typeof managedEngineSetActiveRequestSchema>;

export type ManagedEngineHealthState =
  | "healthy"
  | "degraded"
  | "stopped"
  | "not-installed"
  | "corrupted"
  | "removal-pending"
  | "ownership-mismatch"
  | "unreachable";

export interface ManagedEngineHealthCheck {
  readonly engine: ManagedEngineId;
  readonly state: ManagedEngineHealthState;
  readonly checkedAt: string;
  readonly installedVersion?: string;
  readonly installedRevision?: string;
  readonly runningVersion?: string;
  readonly executableIntact?: boolean;
  readonly endpoint: string;
  readonly latencyMs?: number;
  readonly detail: string;
}

export const externalEngineRequestSchema = z
  .object({
    engine: z.string().min(1).max(80).regex(/^[a-z0-9.-]+$/u),
    installId: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();
export const externalEngineConfirmSchema = externalEngineRequestSchema
  .extend({ token: z.string().uuid() })
  .strict();
export type ExternalEngineRequest = z.infer<typeof externalEngineRequestSchema>;
export type ExternalEngineConfirm = z.infer<typeof externalEngineConfirmSchema>;

export interface ExternalEngineCopy {
  readonly engine: string;
  readonly name: string;
  readonly installId: string;
  readonly location: string;
  readonly owner:
    | "homebrew-formula"
    | "homebrew-cask"
    | "uv-tool"
    | "shared-python"
    | "development"
    | "manual-app"
    | "unknown";
  readonly packageName?: string;
  readonly version?: string;
  readonly inventoryError?: string;
  readonly channel: "stable" | "preview" | "nightly";
  readonly release?: {
    readonly state: "unchecked" | "checking" | "checked" | "offline" | "unknown" | "error" | "rate-limited" | "bundled" | "no-release";
    readonly checkedAt?: string;
    readonly retryAfter?: string;
    readonly message: string;
    readonly latest?: {
      readonly tag: string;
      readonly commit?: string;
      readonly url: string;
      readonly publishedAt?: string;
      readonly releaseId?: number;
      readonly artifacts?: readonly { readonly url: string; readonly sha256: string }[];
    };
  };
  readonly ownerLatest?: string;
  readonly comparison?: "current" | "newer" | "ahead" | "unknown";
  readonly updateAvailable: boolean;
  readonly updateMessage: string;
  readonly instructions: string;
  readonly dependencies: readonly string[];
}

export interface ExternalEnginePreview {
  readonly engine: string;
  readonly installId: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly copy: ExternalEngineCopy;
  readonly targetVersion: string;
  readonly commands: readonly (readonly string[])[];
  readonly constraints: readonly string[];
  readonly ownerPlan: readonly string[];
}

export interface ExternalEngineInventory {
  readonly copies: readonly ExternalEngineCopy[];
  readonly scannedAt?: string;
  readonly errors: readonly string[];
  readonly operation?: {
    readonly installId: string;
    readonly state: "updating" | "succeeded" | "failed";
    readonly message: string;
    readonly logTail: readonly string[];
  };
}
