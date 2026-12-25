import type { ModelInputFormat } from "@orvlet/contracts";
import type { ModelToolWirePlan } from "@orvlet/provider";

export interface AiSdkMessageTransformOptions {
  apiFormat?: string;
  providerOptions?: Record<string, unknown>;
  providerKind?: "openai" | "anthropic" | "openai-compatible" | "gateway" | "custom";
  modelId?: string;
  stripMedia?: boolean;
  inputFormat?: ModelInputFormat;
  /** Native or grammar forms of ApplyPatch and Bash (specs/model-capability-lifecycle.md). */
  toolWire?: ModelToolWirePlan;
}
