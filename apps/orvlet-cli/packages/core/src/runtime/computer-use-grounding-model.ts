// Runtime side of the local vision route for computer_use_ground_target
// (specs/computer-use-local-grounding-v153-row-1413.md). The runtime's live model catalog decides
// which configured local vision model is eligible; the tool owns capture, validation and scope checks.
import { ModelRetryBudget, type ComputerUseGroundingModel, type ComputerUseGroundingModelPort, type ModelSelection } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "./internal.js";
import { selectLocalVisionModel } from "./methods/vision-assist.js";
import { COMPUTER_USE_GROUNDING_QUERY_SOURCE, generateWorkspaceText } from "./methods/workspace-generate-text.js";

const NO_PRIMARY = { providerId: "", modelId: "" };

function sameModel(left: ComputerUseGroundingModel, right: ComputerUseGroundingModel): boolean {
  return left.providerId === right.providerId && left.modelId === right.modelId;
}

export function createComputerUseGroundingModelPort(runtime: AgentRuntimeInternal): ComputerUseGroundingModelPort {
  const current = () => {
    const entry = selectLocalVisionModel(runtime, NO_PRIMARY);
    return entry ? { entry, model: { providerId: entry.providerId, modelId: entry.modelId } } : undefined;
  };
  return {
    select: () => current()?.model,
    async generate(input) {
      const selected = current();
      // The catalog may change between select() and generate(); never send to a model that no longer qualifies.
      if (!selected || !sameModel(selected.model, input.model)) {
        throw new Error("The local vision model for grounding is no longer available.");
      }
      const reasoningLevel = selected.entry.defaultReasoningLevel ?? selected.entry.reasoningLevels[0];
      const selection = {
        providerId: selected.model.providerId,
        modelId: selected.model.modelId,
        ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
      } as ModelSelection;
      const result = await generateWorkspaceText.call(runtime, {
        selection,
        messages: input.messages,
        tools: [],
        querySource: COMPUTER_USE_GROUNDING_QUERY_SOURCE,
        maxOutputTokens: input.maxOutputTokens,
        responseJsonSchema: input.responseJsonSchema,
        temperature: input.temperature,
        modelRetryBudget: ModelRetryBudget.Single,
      }, { abortSignal: input.abortSignal, traceContext: runtime.rootTraceContext });
      return { text: result.text, finishReason: result.finishReason };
    },
  };
}
