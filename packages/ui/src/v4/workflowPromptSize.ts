import {
  resolvePromptProfile,
  type ModelSelectionView,
  type PromptProfile,
  type ProviderSettingsView,
  type SavePersonalModelDraftInput,
} from "@orvlet/provider";
import type { ModelSelection } from "@orvlet/shared";

// specs/dynamic-workflows.md, "Compact prompt size": a Compact model is not offered the workflow
// tools or the Skill tool, so the composer does not send `/workflow` to it and offers to switch that
// model to the Full prompt size instead. `/teamwork` and `/research` are workflows too
// (specs/multi-agent-commands.md, "Prompt size").

const WORKFLOW_COMMAND_RE = /^\/(?:workflow|teamwork|research)(?:\s|$)/i;

/** Commands of the bundled orvlet-guide plugin that start a dynamic workflow. */
export const WORKFLOW_BACKED_COMMAND_NAMES = ["workflow", "teamwork", "research"] as const;

/** True for `/workflow`, `/teamwork` or `/research` (the bundled orvlet-guide plugin commands). */
export function isWorkflowCommandText(text: string): boolean {
  return WORKFLOW_COMMAND_RE.test(text.trim());
}

/** The prompt profile a request with `selection` will use, as the agent resolves it. */
export function resolveSelectionPromptProfile(
  view: Pick<ModelSelectionView, "providers"> | null | undefined,
  selection: Pick<ModelSelection, "providerId" | "modelId"> | null | undefined,
): PromptProfile | null {
  if (!view || !selection) return null;
  const provider = view.providers.find((item) => item.providerId === selection.providerId);
  const model = provider?.models.find((item) => item.modelId === selection.modelId);
  if (!provider || !model) return null;
  return resolvePromptProfile({
    preference: model.config.properties?.promptProfile,
    baseUrl: provider.config.api?.baseUrl,
    contextWindow: model.config.properties?.contextWindow,
  });
}

export interface WorkflowPromptSizeNotice {
  readonly providerId: string;
  readonly modelId: string;
}

/**
 * Whether sending `text` with `selection` must stop at the prompt size notice: a `/workflow`
 * command, dynamic workflows allowed, and a model whose prompt resolves to Compact.
 */
export function resolveWorkflowPromptSizeNotice(input: {
  text: string;
  dynamicWorkflowEnabled: boolean;
  view: Pick<ModelSelectionView, "providers"> | null | undefined;
  selection: Pick<ModelSelection, "providerId" | "modelId"> | null | undefined;
}): WorkflowPromptSizeNotice | null {
  if (!input.dynamicWorkflowEnabled || !isWorkflowCommandText(input.text)) return null;
  const profile = resolveSelectionPromptProfile(input.view, input.selection);
  if (profile !== "compact" && profile !== "minimal") return null;
  return { providerId: input.selection!.providerId, modelId: input.selection!.modelId };
}

/**
 * The model settings save that sets Prompt size to Full for one model: the model's personal
 * configuration with `properties.promptProfile = "full"`, everything else unchanged (the value the
 * model settings dialog writes for Full).
 */
export function buildFullPromptProfileDraft(
  view: ProviderSettingsView,
  target: WorkflowPromptSizeNotice,
): SavePersonalModelDraftInput | null {
  const provider = view.providers.find((item) => item.providerId === target.providerId);
  const model = provider?.models.find((item) => item.modelId === target.modelId);
  if (!model) return null;
  const personalConfig = structuredClone(model.personalExactConfig ?? {});
  return {
    providerId: target.providerId,
    originalModelId: target.modelId,
    nextModelId: target.modelId,
    personalConfig: {
      ...personalConfig,
      properties: { ...personalConfig.properties, promptProfile: "full" },
    },
    ...(model.useRecommendedConfig === undefined
      ? {}
      : { useRecommendedConfig: model.useRecommendedConfig }),
    basedOnRevision: view.revision,
  };
}
