/** Shared install-plan types; recipes depend on these without importing the installer owner. */
import type { ManagedEngineCommandPreview } from "@orvlet/shared/managed-engine-installs";

export interface ManagedEngineTools {
  readonly git?: string;
  readonly cmake?: string;
  readonly python3?: string;
  readonly go?: string;
  /** The active developer directory (`xcode-select -p`), when Xcode or the Command Line Tools are installed. */
  readonly developerDir?: string;
  readonly compiler?: string;
}

export interface PlannedStep extends ManagedEngineCommandPreview {
  readonly cwd: string;
  /** What Main checks after the step. */
  readonly check?: "head-equals-pin" | "metal-devices" | "exit-zero" | "go-version" | "ollama-version" | "omlx-version" | "rapid-version" | "vllm-version" | "sglang-version" | "mlxlm-version" | "mtplx-version" | "mlxserve-digest" | "mlxserve-paths" | "mlxserve-types" | "mlxserve-version" | "mistral-archive" | "mistral-version";
}

