import assert from "node:assert/strict";
import { test } from "node:test";
import { adapterRunDecision, watchModel, watchModelInstalled, WATCH_MODELS } from "@orvlet/shared";

test("recognises the watch models with their licences", () => {
  assert.equal(watchModel("unlimited-ocr-2")?.license.id, "mit");
  const idol = watchModel("idol");
  assert.equal(idol?.license.id, "apache-2.0");
  assert.match(idol?.engineSupport ?? "", /local.*model3d.*Media.*Create/iu);
  assert.equal(idol?.engineRoute, undefined, "the external route is opt-in");
  assert.match(watchModel("pika-h3-flex")!.license.summary, /excludes the European Union.*United States/u);
  assert.equal(WATCH_MODELS.filter((model) => model.baseModelId === "minimax-h3").length, 2);
});

test("an adapter is refused without its base model and allowed with it", () => {
  const adapter = watchModel("open-h3-regenerate-2k")!;
  const refusal = adapterRunDecision(adapter, new Set());
  assert.equal(refusal.ok, false);
  assert.match(refusal.ok ? "" : refusal.reason, /needs its base model MiniMax-H3/u);
  assert.equal(adapterRunDecision(adapter, new Set(["minimax-h3"])).ok, true);
});

test("installed detection matches owner--name folders and bare names", () => {
  const ocr = watchModel("unlimited-ocr-2")!;
  assert.equal(watchModelInstalled(ocr, [{ id: "baidu--Unlimited-OCR-2" }]), true);
  assert.equal(watchModelInstalled(ocr, [{ id: "Unlimited-OCR-2" }]), true);
  assert.equal(watchModelInstalled(ocr, [{ id: "qwen--other" }]), false);
});
