import assert from "node:assert/strict";
import test from "node:test";
import { orvletEngineModelSchema } from "@orvlet/shared/orvlet-engine";
import { engineLoadRequestWithBudget } from "../src/settings/local-models/engineMemoryBudget.js";
import { DEFAULT_ENGINE_LOAD_CHOICES, draftCandidates } from "../src/settings/local-models/engineRuntimeShared.js";

const base = { id: "target", name: "Target", format: "mlx", kind: "chat", source: "orvlet",
  path: "/models/target", sizeBytes: 20, readiness: "Ready" };
const target = orvletEngineModelSchema.parse({ ...base, mtp: true });

for (const kind of ["dflash2", "dspark", "eagle3"] as const) {
  test(`Load routes the selected ${kind} package from installed metadata, never the repository name`, () => {
    const selectionField = kind === "eagle3" ? "mtpAssistant" : "draftModel";
    const draft = orvletEngineModelSchema.parse({ ...base, id: "draft", kind: "unsupported", sizeBytes: 10,
      accelerationComponents: [{ kind, storage: "standalone", selectionField }] });
    const unrelated = orvletEngineModelSchema.parse({ ...base, id: kind, kind: "unsupported" });
    assert.deepEqual(draftCandidates([draft, unrelated]).map((item) => item.id), [draft.id]);
    assert.equal(engineLoadRequestWithBudget(target, DEFAULT_ENGINE_LOAD_CHOICES, [draft]).options[selectionField], undefined);
    const selected = { ...DEFAULT_ENGINE_LOAD_CHOICES, draftModel: draft.id };
    const request = engineLoadRequestWithBudget(target, selected, [draft]);
    assert.equal(request.refusal, undefined);
    assert.equal(request.options[selectionField], draft.id);
    assert.equal(request.options.mtpDepth, kind === "eagle3" ? 1 : undefined);
    assert.equal(request.options[kind === "eagle3" ? "draftModel" : "mtpAssistant"], undefined);
    const gguf = orvletEngineModelSchema.parse({ ...base, format: "gguf" });
    assert.match(engineLoadRequestWithBudget(gguf, selected, [draft]).refusal ?? "", /different local MLX target/u);
    assert.match(engineLoadRequestWithBudget(target, { ...selected, kvBits: 8 }, [draft]).refusal ?? "", /16-bit cache/u);
    assert.match(engineLoadRequestWithBudget(target, { ...selected, parallel: 2 }, [draft]).refusal ?? "", /one request at a time/u);
  });
}
