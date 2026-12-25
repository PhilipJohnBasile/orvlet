// Pure handler for Weight-Space Programming operations in Main (ledger row 3016).
import { isAbsolute, join } from "node:path";
import type { WeightSpaceRequest, WeightSpaceResponse } from "@orvlet/shared/weight-space";
import { runWspKldQuantizeSession } from "@orvlet/services/weight-space/wspKldQuantizeService";
import { applyWeightEdits, assertEdits, previewWeightEdits } from "./weightSpaceEdit.js";
import { inspectWeightFile, loadWeightFile } from "./weightSpaceLoad.js";
import { runNextTokenProbe, runWeightKernel } from "./weightSpaceKernel.js";
import { verifyReceipt } from "./weightSpaceReceipt.js";
import { saveReasoningTrace } from "./weightSpaceTrace.js";
import { evaluatePolicy, readPolicyScene } from "./weightSpacePolicy.js";

import { engineEvaluatorOptions } from "./weightSpaceEngineEvaluator.js";

const PROBE_PROMPT = "def add(a, b):\n    return a + b\n\ndef mul(a, b):\n    return";

function localPath(value: string, label: string): string {
  if (!isAbsolute(value)) throw new Error(`${label} must be an absolute path.`);
  return value;
}

function assertLocalProjectWritable(workspaceIdentity?: string): void {
  if (workspaceIdentity?.trim().startsWith("remote:")) {
    throw new Error("Remote workspaces cannot write local Weight Space artifacts or receipts.");
  }
}

export async function handleWeightSpaceRequest(request: WeightSpaceRequest): Promise<WeightSpaceResponse> {
  switch (request.op) {
    case "inspect": {
      return { ok: true, inspection: await inspectWeightFile(localPath(request.path, "The weights file")) };
    }
    case "preview": {
      const loaded = await loadWeightFile(localPath(request.path, "The weights file"));
      assertEdits(request.edits);
      return { ok: true, preview: await previewWeightEdits(loaded, request.edits) };
    }
    case "apply": {
      assertLocalProjectWritable(request.workspaceIdentity);
      const loaded = await loadWeightFile(localPath(request.path, "The weights file"));
      assertEdits(request.edits);
      const applied = await applyWeightEdits(request.path, loaded, request.edits, {
        workspacePath: localPath(request.workspacePath, "The workspace"),
        mode: request.mode,
        ...(request.note ? { note: request.note } : {}),
        ...(request.failure ? { failure: request.failure } : {}),
        ...(request.budget ? { budget: request.budget } : {}),
        ...(request.scenePath ? { scenePath: localPath(request.scenePath, "The scene file") } : {}),
        ...(request.kernel ? { kernel: request.kernel } : {}),
        probe: (source, edited) => runNextTokenProbe({ source, edited, prompt: PROBE_PROMPT }),
      });
      return { ok: true, applied };
    }
    case "kernel": {
      return {
        ok: true,
        kernel: await runWeightKernel({
          source: localPath(request.path, "The weights file"),
          code: request.code,
          maxForwardPasses: request.maxForwardPasses,
        }),
      };
    }
    case "trace": {
      assertLocalProjectWritable(request.workspaceIdentity);
      const result = await saveReasoningTrace(
        localPath(request.path, "The weights file"),
        localPath(request.workspacePath, "The workspace"),
        request.trace,
        request.mode,
      );
      return { ok: true, tracePath: result.tracePath };
    }
    case "evaluate": {
      const loaded = await loadWeightFile(localPath(request.path, "The weights file"));
      const { scene, sha256 } = await readPolicyScene(localPath(request.scenePath, "The scene file"));
      const result = evaluatePolicy(loaded, scene, sha256);
      const { firstFailure, ...rest } = result;
      return {
        ok: true,
        evaluation: {
          ...rest,
          ...(firstFailure
            ? {
                firstFailure: {
                  start: firstFailure.start,
                  outcome: firstFailure.outcome,
                  steps: firstFailure.steps,
                  actions: firstFailure.actions,
                  positions: firstFailure.positions,
                },
              }
            : {}),
        },
      };
    }
    case "verify": {
      return { ok: true, verification: await verifyReceipt(localPath(request.receiptPath, "The receipt")) };
    }
    case "quantizeKld": {
      assertLocalProjectWritable(request.workspaceIdentity);
      return {
        ok: true,
        quantizeKld: await runWspKldQuantizeSession({
          checkpointPath: localPath(request.path, "The weights file"),
          ...(await engineEvaluatorOptions(request.path, process.resourcesPath && join(process.resourcesPath, "orvlet-engine", "orvlet-engine"))),
          ...(request.workspacePath ? { workspacePath: localPath(request.workspacePath, "The workspace") } : {}),
          targetBpw: request.targetBpw,
          stepCap: request.stepCap,
          calibrationSet: request.calibrationSet,
          rebalanceEnabled: request.rebalanceEnabled,
        }),
      };
    }
  }
}
