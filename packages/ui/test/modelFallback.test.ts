import assert from "node:assert/strict";
import test from "node:test";
import {
  createProviderModelDraftValues,
  resolveProviderModelDraftCommit,
} from "../src/settings/model-provider-section/ProviderModelMetadata.js";
import type { ProviderSettingsFormModel } from "../src/lib/providerSettingsFormTypes.js";

function cloudModel(personalProperties: Record<string, unknown> = {}): ProviderSettingsFormModel {
  const inherited = {
    enabled: true,
    properties: {
      contextWindow: 200_000,
      supportsToolCall: true,
      inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsPdf: false },
    },
    optionSpecs: {
      reasoningLevel: { values: ["default"], map: "{}" },
      maxOutputTokens: { max: 8192, map: "{}" },
    },
  };
  return {
    kind: "candidate",
    modelId: "fast-model",
    builtin: false,
    inheritedConfig: inherited as never,
    personalConfig: (Object.keys(personalProperties).length > 0
      ? { properties: personalProperties }
      : {}) as never,
    useRecommendedConfig: true,
    config: { ...inherited, properties: { ...inherited.properties, ...personalProperties } } as never,
    hasPersonalConfig: Object.keys(personalProperties).length > 0,
    executable: true,
    selectable: true,
  };
}

const LIST = [
  { providerId: "other-cloud", modelId: "backup" },
  { providerId: "ollama", modelId: "qwen3.8:27b" },
];

// specs/provider-neutral-models.md "Model fallback".
test("the editor starts with the stored fallback list and an empty list when there is none", () => {
  assert.deepEqual(createProviderModelDraftValues(cloudModel()).fallbackModelsValue, []);
  assert.deepEqual(
    createProviderModelDraftValues(cloudModel({ fallbackModels: LIST })).fallbackModelsValue,
    LIST,
  );
});

test("saving stores the ordered list and clearing it removes the field", () => {
  const model = cloudModel({ price: { inputPerMillion: 1 } });
  const saved = resolveProviderModelDraftCommit({
    currentModel: model,
    draft: { ...createProviderModelDraftValues(model), fallbackModelsValue: [LIST[1]!, LIST[0]!] },
  });
  assert.equal(saved.status, "commit");
  if (saved.status !== "commit") return;
  assert.deepEqual(saved.model.personalConfig.properties?.fallbackModels, [LIST[1], LIST[0]]);
  assert.deepEqual(saved.model.personalConfig.properties?.price, { inputPerMillion: 1 });

  const withList = cloudModel({ fallbackModels: LIST });
  const cleared = resolveProviderModelDraftCommit({
    currentModel: withList,
    draft: { ...createProviderModelDraftValues(withList), fallbackModelsValue: [] },
  });
  assert.equal(cleared.status, "commit");
  if (cleared.status !== "commit") return;
  assert.equal(cleared.model.personalConfig.properties?.fallbackModels, undefined);
});

test("a draft without the field keeps the stored list", () => {
  const withList = cloudModel({ fallbackModels: LIST });
  const { fallbackModelsValue: _omitted, ...draft } = createProviderModelDraftValues(withList);
  const result = resolveProviderModelDraftCommit({ currentModel: withList, draft });
  assert.equal(result.status, "commit");
  if (result.status !== "commit") return;
  assert.deepEqual(result.model.personalConfig.properties?.fallbackModels, LIST);
});

test("the fallback notice stays visible outside the collapsed work group", async () => {
  const { buildConversationTurnWorkSegments } = await import("../src/v4/conversationTurnWorkSegments.js");
  const user = { kind: "userInput", rowId: "user", turnId: "t1" };
  const tool = (id: string) => ({ kind: "toolCall", rowId: id, turnId: "t1", toolName: "Read", status: "completed" });
  const notice = {
    kind: "timelineMarker",
    rowId: "model-fallback:1",
    turnId: "t1",
    lane: "assistantWork",
    marker: { type: "modelFallback", fromProvider: "a", fromModel: "A", toProvider: "b", toModel: "B", cause: "429" },
  };
  const answer = { kind: "assistantText", rowId: "answer", turnId: "t1", state: "completed" };
  const [segment] = buildConversationTurnWorkSegments({
    key: "t1",
    orderedRows: [user, tool("tool-1"), notice, tool("tool-2"), answer] as never,
    assistantTailRows: [],
    isRunning: false,
    isLastTurn: true,
    isInterrupted: false,
    forceOpenHistory: false,
    timelineOnly: false,
  });
  assert.ok(segment);
  assert.deepEqual(
    segment.assistantHistoryRows.map((row) => row.rowId),
    ["tool-1", "tool-2"],
    "the notice is not part of the collapsible history",
  );
  assert.deepEqual(
    segment.flowItems.map((item) =>
      "rows" in item ? `${item.kind}:${item.rows.map((row) => row.rowId).join(",")}` : `${item.kind}:${"row" in item ? item.row.rowId : ""}`,
    ),
    ["userInput:user", "assistantWork:model-fallback:1", "assistantHistory:tool-1,tool-2", "assistantText:answer"],
  );
});
