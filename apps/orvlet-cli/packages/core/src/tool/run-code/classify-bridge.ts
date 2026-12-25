// The `models.classify()` bridge for RunCode programs (row 3401), extracted from
// program-runner.ts so that file stays under the line limit. The bridge validates the request
// with the shared schema before any backend call, refuses `multiLabel` (a single decision
// cannot produce multi-label scores), counts the call against the program's call budget, and
// pauses the program timer while the backend runs. With no backend supplied it fails closed.

import type { ModelsClassifyPort } from "../context-support-types.js";
import {
  modelsClassifyRequestSchema,
  validateAndNormalizeClassifyResult,
} from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";

export interface ClassifyBridgeDeps {
  backend: ModelsClassifyPort | undefined;
  signal: AbortSignal;
  send: (message: unknown) => void;
  pump: () => void;
  queue: Array<() => void>;
  /** Counts the call against the budget and marks it in flight; false when over budget. */
  begin: () => boolean;
  /** Marks a queued call finished (in flight and running counts, timer tick). */
  end: () => void;
  isSettled: () => boolean;
  maxCalls: number;
}

export function createClassifyHandler(deps: ClassifyBridgeDeps) {
  const reject = (id: string, text: string) =>
    deps.send({ kind: "result", id, ok: false, tool: "models.classify", text });
  return (id: string, request: unknown) => {
    if (!deps.backend) {
      reject(id, "models.classify() is not available in this session.");
      return;
    }
    let parsed;
    try {
      parsed = modelsClassifyRequestSchema.parse(request);
    } catch (error) {
      reject(id, `Invalid models.classify() request: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (parsed.multiLabel) {
      reject(id, "models.classify() does not support multiLabel: a single decision cannot produce multi-label scores.");
      return;
    }
    if (!deps.begin()) {
      reject(id, `A program may make at most ${deps.maxCalls} tool calls.`);
      return;
    }
    deps.queue.push(() => {
      void deps.backend!
        .classify(parsed, deps.signal)
        .then((raw) => validateAndNormalizeClassifyResult(parsed, raw))
        .then(
          (normalized) => ({ ok: true as const, text: JSON.stringify(normalized) }),
          (error: unknown) => ({
            ok: false as const,
            text: error instanceof Error ? error.message : String(error),
          }),
        )
        .then((result) => {
          deps.end();
          if (deps.isSettled()) return;
          deps.send({ kind: "result", id, ok: result.ok, tool: "models.classify", text: result.text });
          deps.pump();
        });
    });
    deps.pump();
  };
}
