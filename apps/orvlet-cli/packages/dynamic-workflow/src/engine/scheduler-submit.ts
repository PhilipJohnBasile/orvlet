/**
 * scheduler.ts hit the oxlint max-lines limit (400), so the two responsibilities
 * (submit_result arriving, turn end and its repair / nudge budget and submit normalization) are extracted into this file;
 * the public API is still exported from scheduler.ts.
 *
 * The free function {@link SubmitSeam} takes the scheduler's live node table and the two settlement entry points; AskScheduler's
 * submitAttempted / turnEnded are just a thin wrapper.
 */

import type { AskNode, SchedulerHost } from "./scheduler-types.js";
import type { InstanceRef, Violation } from "./types.js";
import { REPAIR_ATTEMPTS, WorkflowError } from "./types.js";

/** Exposes the scheduler's minimal result-processing cluster: check the live node and act on the result. */
export interface SubmitSeam {
  readonly host: SchedulerHost;
  /** Checks whether the node is in liveNodes (returns undefined otherwise). */
  liveNode(instance: InstanceRef): AskNode | undefined;
  settleOk(node: AskNode, artifact: unknown): void;
  settleFailed(node: AskNode, error: WorkflowError): void;
}

export function handleSubmitAttempted(
  seam: SubmitSeam,
  instance: InstanceRef,
  payload: unknown,
): void {
  const node = seam.liveNode(instance);
  if (node === undefined || node.settled) return;
  // An untyped ask does not provide submit_result; even if one is received, it is not counted.
  if (!node.spec.typed) return;

  const { value, violations } = normalizeSubmit(seam.host, node.spec.schema, payload);
  if (violations.length === 0) {
    seam.host.driver.respondToSubmit(instance, { kind: "accept" });
    seam.settleOk(node, value);
    return;
  }
  if (node.repairsRemaining > 0) {
    node.repairsRemaining--;
    const attempt = REPAIR_ATTEMPTS - node.repairsRemaining;
    seam.host.driver.respondToSubmit(instance, { kind: "reject", violations });
    seam.host.record({ type: "node-repairing", instance, attempt, violations });
    return;
  }
  seam.host.driver.cancelAsk(instance);
  seam.settleFailed(
    node,
    new WorkflowError(
      "ValidationFailed",
      "submit_result failed schema validation repeatedly and the repair budget is exhausted.",
      { violations },
    ),
  );
}

/**
 * Leniently normalizes a submit payload: the original value is validated first, and only when it
 * fails validation and is a string is a single JSON.parse attempted. The parsed value is used only
 * if it then validates (both the accepted value and the outcome are journaled).
 *
 * Observed with real models over Anthropic-compatible endpoints: they often send the `result`
 * argument of `submit_result` as a serialized JSON string (e.g. `"{\"title\":...}"`) instead of an
 * object, so the validator correctly reported "expected object, got string" and runs failed
 * repeatedly. The legacy script workflow's `parseStructuredResponse` already tolerated this; this is
 * the same tolerance, but schema-aware:
 *   1. The original value directly → use the original value, do not parse (for a legal string result, such as `string | null` schema, `"42"` must stay `"42"`).
 *   2. Its value is a string → a single JSON.parse (no looping, no repeated parsing; following legacy, after re-examination the re-evaluated value is used).
 *   3. otherwise → return the original value + original violations; modeling repair.
 * The engine is a pure package: JSON.parse is deterministic and has no I/O, so it is safe here.
 */
function normalizeSubmit(
  host: SchedulerHost,
  schema: unknown,
  payload: unknown,
): { value: unknown; violations: Violation[] } {
  const direct = host.validate(schema, payload);
  if (direct.length === 0) return { value: payload, violations: [] };
  if (typeof payload === "string") {
    try {
      const parsed = JSON.parse(payload);
      const after = host.validate(schema, parsed);
      if (after.length === 0) return { value: parsed, violations: [] };
      // bug: the analysis succeeded, but the analysis value was not yet available at analysis time.
      // `direct` violation ("$: expected object, got string"): what the model sees is actually an uncoded object, not one produced by repair,
      // Only duplicate keys / double encoding / degradation to "{}" / exhausted repair — these violations must describe a value the model can modify,
      // So here we fall back to `after` (the analysis of route-level violations on the object); the single-solution contract is unchanged.
      return { value: parsed, violations: after };
    } catch {
      // Non-JSON string: JSON.parse throws, falling back to a violation on the raw value, which the model repairs.
    }
  }
  return { value: payload, violations: direct };
}

export function handleTurnEnded(seam: SubmitSeam, instance: InstanceRef, finalText: string): void {
  const node = seam.liveNode(instance);
  if (node === undefined || node.settled) return;
  if (!node.spec.typed) {
    seam.settleOk(node, finalText);
    return;
  }
  if (node.nudgesRemaining > 0) {
    node.nudgesRemaining--;
    seam.host.driver.respondToSubmit(instance, { kind: "nudge" });
    seam.host.record({ type: "node-nudged", instance });
    return;
  }
  seam.host.driver.cancelAsk(instance);
  seam.settleFailed(
    node,
    new WorkflowError(
      "ResultNotSubmitted",
      "The typed ask ended without a submit_result call, so there is no result.",
      { finalText },
    ),
  );
}
