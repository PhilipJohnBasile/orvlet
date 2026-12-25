import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { orvletEngineModelSchema } from "@orvlet/shared/orvlet-engine";
import { AccelerationComponentInfo } from "../src/settings/model-library/AccelerationComponentInfo.js";

const model = { id: "orvlet/target", name: "Target", source: "orvlet", format: "mlx",
  path: "/private/models/target", sizeBytes: 10, kind: "chat", readiness: "Ready", deletable: true };
const component = { kind: "dspark", storage: "standalone", selectionField: "draftModel" };


test("legacy engine responses remain valid; package info never promotes installed to qualified", () => {
  assert.equal(orvletEngineModelSchema.safeParse(model).success, true);
  const parsed = orvletEngineModelSchema.parse({ ...model, accelerationComponents: [component] });
  const html = renderToStaticMarkup(createElement(AccelerationComponentInfo, { model: parsed }));
  assert.match(html, /DSpark/);
  assert.match(html, /Loadable: unverified/);
  assert.match(html, /Correct: unverified/);
  assert.match(html, /Faster: unverified/);
  assert.match(html, /License: unknown/);
  assert.match(html, /Revision: unknown/);
  assert.match(html, /draftModel/);
});

test("companion license stays independent and removal belongs to the target transaction", () => {
  const parsed = orvletEngineModelSchema.parse({ ...model,
    license: { id: "mit", category: "permissive", requiresAcceptance: false, summary: "Target only" },
    accelerationComponents: [{ kind: "dflash2", storage: "companion", selectionField: "draftModel",
      revision: "a".repeat(40) }] });
  const html = renderToStaticMarkup(createElement(AccelerationComponentInfo, { model: parsed }));
  assert.match(html, /License: unknown/);
  assert.doesNotMatch(html, /Target only/);
  assert.match(html, /updated and removed with this model/);
});

test("embedded MTP is a target capability and external data stays externally managed", () => {
  const parsed = orvletEngineModelSchema.parse({ ...model, source: "huggingface", deletable: false,
    accelerationComponents: [{ kind: "native-mtp", storage: "embedded", selectionField: "mtpDepth" }] });
  const html = renderToStaticMarkup(createElement(AccelerationComponentInfo, { model: parsed }));
  assert.match(html, /target capability/);
  assert.match(html, /Externally managed/);
  assert.doesNotMatch(html, /<button/);
});
