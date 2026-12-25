// How Orvlet's ApplyPatch and Bash tools travel to one model of one provider
// (specs/model-capability-lifecycle.md, "Tools on the wire"). Pure: decided from the provider's API
// format and the user's own declaration of the model; never from a model or family name.

import type { ModelRequestControls } from "@orvlet/shared/model-config";
import type { ProviderCredentialSourceType } from "./provider-data-schema.js";
import type { ProviderApiType } from "./provider-config.js";
import { describeProviderRequestEndpoint } from "./provider-request-options.js";

/** `function`: a JSON function tool (the default for every model). */
export type ApplyPatchWire = "function" | "native" | "grammar";
export type ShellWire = "function" | "native";

export interface ModelToolWirePlan {
  /** ApplyPatch: a function tool, the native `apply_patch` tool, or a Lark-grammar custom tool. */
  readonly applyPatch: ApplyPatchWire;
  /** Bash: a function tool or the native `shell` tool. */
  readonly shell: ShellWire;
  /** Declared forms this provider cannot carry, as "Not sent: …" notes. */
  readonly notes: readonly string[];
}

export const FUNCTION_TOOL_WIRE: ModelToolWirePlan = { applyPatch: "function", shell: "function", notes: [] };

/**
 * The wire form of ApplyPatch and Bash for a model: native tool items and the grammar tool exist
 * only in the OpenAI Responses API, and only when the model's declaration names them. Native
 * `apply_patch` wins over the grammar form when both are declared.
 */
export function resolveModelToolWire(input: {
  readonly apiType: ProviderApiType;
  readonly credentialSourceType?: ProviderCredentialSourceType;
  readonly modelControls?: ModelRequestControls | null;
}): ModelToolWirePlan {
  const controls = input.modelControls;
  const nativeTools = controls?.nativeTools ?? [];
  const wantsGrammar = controls?.customTools === true;
  if (nativeTools.length === 0 && !wantsGrammar) return FUNCTION_TOOL_WIRE;
  if (input.apiType !== "openai-responses") {
    const endpoint = describeProviderRequestEndpoint(input.apiType, input.credentialSourceType);
    const notes: string[] = [];
    for (const tool of nativeTools) {
      const orvletTool = tool === "apply_patch" ? "ApplyPatch" : "Bash";
      notes.push(`Not sent: ${endpoint} has no native ${tool} tool; ${orvletTool} is sent as a JSON function tool.`);
    }
    if (wantsGrammar) {
      notes.push(`Not sent: ${endpoint} has no grammar (custom) tools; ApplyPatch is sent as a JSON function tool.`);
    }
    return { ...FUNCTION_TOOL_WIRE, notes };
  }
  const nativePatch = nativeTools.includes("apply_patch");
  return {
    applyPatch: nativePatch ? "native" : wantsGrammar ? "grammar" : "function",
    shell: nativeTools.includes("shell") ? "native" : "function",
    notes:
      nativePatch && wantsGrammar
        ? ["Not used: the grammar form of ApplyPatch, because this model also accepts the native apply_patch tool."]
        : [],
  };
}

/** One line per tool for the model editor's "On this provider" summary. */
export function describeModelToolWire(plan: ModelToolWirePlan): readonly string[] {
  const patch =
    plan.applyPatch === "native"
      ? "ApplyPatch is sent as the native apply_patch tool; the model's apply_patch_call items run through ApplyPatch with its approvals."
      : plan.applyPatch === "grammar"
        ? "ApplyPatch is sent as a custom tool whose plain-text input follows a Lark grammar of the patch format."
        : "ApplyPatch is sent as a JSON function tool.";
  const shell =
    plan.shell === "native"
      ? "Bash is sent as the native shell tool; the model's shell_call items run through Bash with its approvals and working folder."
      : "Bash is sent as a JSON function tool.";
  return [patch, shell, ...plan.notes];
}
