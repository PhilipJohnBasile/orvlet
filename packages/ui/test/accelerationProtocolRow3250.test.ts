import assert from "node:assert/strict";
import test from "node:test";
import { orvletEngineModelSchema } from "@orvlet/shared/orvlet-engine";
const model = { id: "orvlet/target", name: "Target", source: "orvlet", format: "mlx",
  path: "/private/models/target", sizeBytes: 10, kind: "chat", readiness: "Ready", deletable: true };
const component = { kind: "dspark", storage: "standalone", selectionField: "draftModel" };

test("component protocol rejects unknown families, cross-wired routes and invented MTP downloads", () => {
  assert.equal(orvletEngineModelSchema.safeParse({ ...model, accelerationComponents: [component] }).success, true);
  for (const bad of [
    { ...component, kind: "eagle4" },
    { ...component, kind: "eagle3" },
    { ...component, kind: "native-mtp" },
    { ...component, kind: "native-mtp", selectionField: "mtpDepth", storage: "standalone" },
    { ...component, storage: "embedded" },
    { ...component, revision: "main" },
    { ...component, correct: true },
  ]) assert.equal(orvletEngineModelSchema.safeParse({ ...model, accelerationComponents: [bad] }).success, false);
});
