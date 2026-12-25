import assert from "node:assert/strict";
import test from "node:test";
import { trainingRequestSchema } from "@orvlet/shared/train-and-export";
import { handleModelFoundryRequest } from "../src/main/training/modelFoundryIpc.js";

test("trainAndExport schema validates and executes all Model Foundry pure-CPU ops", async () => {
  const overviewReq = trainingRequestSchema.parse({ op: "modelFoundry", action: { kind: "overview" } });
  assert.equal(overviewReq.op, "modelFoundry");
  const overviewRes = await handleModelFoundryRequest(overviewReq);
  assert.equal(overviewRes.ok, true);
  assert.equal(overviewRes.modelFoundry?.pureCpuOnly, true);
  assert.equal(overviewRes.modelFoundry?.gpuTouched, false);
  assert.equal(overviewRes.modelFoundry?.pillars?.length, 9);

  const doctorReq = trainingRequestSchema.parse({
    op: "modelFoundry",
    action: { kind: "doctor", peerCount: 2 },
  });
  const doctorRes = await handleModelFoundryRequest(doctorReq);
  assert.equal(doctorRes.ok, true);
  assert.equal(doctorRes.modelFoundry?.passed, true);

  const evalReq = trainingRequestSchema.parse({
    op: "modelFoundry",
    action: {
      kind: "evaluate",
      prompt: "Optimize Swift 6 actor Metal 4 kernel and GGUF v3 quant",
      filePaths: ["Sources/Daemon.swift", "weights.gguf"],
      ggufDtype: "F32",
    },
  });
  const evalRes = await handleModelFoundryRequest(evalReq);
  assert.equal(evalRes.ok, true);
  assert.equal(evalRes.modelFoundry?.passed, true);
});
