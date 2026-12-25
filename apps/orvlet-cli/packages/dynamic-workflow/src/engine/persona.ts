// Actor persona normalization and validation (specs/dynamic-workflows.md, "Per-actor tool lists").
import { WorkflowError, type PersonaSpec } from "./types.js";

/** Bounds of a persona's `tools` list; see {@link PersonaSpec.tools}. */
export const PERSONA_TOOLS_MAX_ENTRIES = 64;
export const PERSONA_TOOL_NAME_MAX_LENGTH = 128;

/**
 * Why a persona's `tools` value cannot be used, or undefined when it can (absent, or an array of
 * at most 64 non-empty strings of at most 128 characters). specs/dynamic-workflows.md.
 */
export function personaToolsProblem(tools: unknown): string | undefined {
  if (tools === undefined) return undefined;
  if (!Array.isArray(tools)) return "tools must be an array of tool names.";
  if (tools.length > PERSONA_TOOLS_MAX_ENTRIES) {
    return `tools may name at most ${PERSONA_TOOLS_MAX_ENTRIES} tools.`;
  }
  for (const tool of tools) {
    if (typeof tool !== "string" || tool.trim() === "" || tool.length > PERSONA_TOOL_NAME_MAX_LENGTH) {
      return `every entry of tools must be a tool name of 1 to ${PERSONA_TOOL_NAME_MAX_LENGTH} characters.`;
    }
  }
  return undefined;
}

/** The run-failing error for a persona whose `tools` cannot be used, or undefined. */
export function personaToolsError(spec: PersonaSpec, actorId: string): WorkflowError | undefined {
  const problem = personaToolsProblem(spec.tools);
  return problem === undefined
    ? undefined
    : new WorkflowError("InvalidActorTools", `Subagent ${actorId}: ${problem}`);
}

/** The run-failing error for a persona whose `isolation` is not `"worktree"`, or undefined. */
export function personaIsolationError(spec: PersonaSpec, actorId: string): WorkflowError | undefined {
  const isolation = (spec as { isolation?: unknown }).isolation;
  if (isolation === undefined || isolation === "worktree") return undefined;
  return new WorkflowError(
    "InvalidActorIsolation",
    `Subagent ${actorId}: isolation must be "worktree" when it is set.`,
  );
}

/** Bounds of a persona's `model` pin; see {@link PersonaSpec.model}. */
export const PERSONA_MODEL_MAX_LENGTH = 512;

/**
 * Why a persona's `model` value cannot be used, or undefined when it can (absent, or a
 * provider-qualified `providerId/modelId` selection of at most 512 characters). The host
 * registry decides whether that provider/model can be constructed; the engine only bounds the
 * shape. specs/dynamic-workflows.md, "Per-actor model".
 */
export function personaModelProblem(model: unknown): string | undefined {
  if (model === undefined) return undefined;
  if (typeof model !== "string" || model.length === 0 || model.length > PERSONA_MODEL_MAX_LENGTH) {
    return `model must be a provider-qualified selection ("providerId/modelId") of at most ${PERSONA_MODEL_MAX_LENGTH} characters.`;
  }
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1 || /\s/u.test(model)) {
    return `model must be a provider-qualified selection ("providerId/modelId").`;
  }
  return undefined;
}

/** The run-failing error for a persona whose `model` cannot be used, or undefined. */
export function personaModelError(spec: PersonaSpec, actorId: string): WorkflowError | undefined {
  const problem = personaModelProblem((spec as { model?: unknown }).model);
  return problem === undefined
    ? undefined
    : new WorkflowError("InvalidActorModel", `Subagent ${actorId}: ${problem}`);
}

/** Persona normalization: a string is the system prompt; the display name falls back to `name`. */
export function normalizePersona(
  name: string | undefined,
  persona: string | PersonaSpec | undefined,
): PersonaSpec {
  const base: PersonaSpec =
    typeof persona === "string" ? { system: persona } : persona ? { ...persona } : {};
  if (base.name === undefined && name !== undefined) base.name = name;
  return base;
}
