/**
 * To keep engine.ts under the oxlint max-lines limit (400), the `report()` publication paths (serious detection,
 * replay weight, labeling, two upper limits, one write) are dissolved into this document; the public side is still exported from engine.ts.
 *
 * The free function {@link EngineState} reads the engine state; WorkflowEngine.report is just a thin wrapper.
 */

import { inputHash } from "./hash.js";
import { REPORT_CAPS } from "../facade/report-caps.js";
import { declaredPresetIds, isDeclaredPreset } from "./engine-artifacts.js";
import { hashMismatch } from "./scheduler.js";
import type { EngineState } from "./engine-state.js";
import type { InstanceRef } from "./types.js";
import { refToString, WorkflowError } from "./types.js";

/**
 * Publication of an Intermediate Result (Boundary A of `report`). Synchronous, no return value, no driver return:
 * one journal line is written + one incident ends.
 *
 * Four things happen in order:
 *
 * 1. **Write the first line**. Using `JSON.stringify` gets two things at once: whether the item can actually be JSON
 *    and its bytes (the measure of the upper limit). canonicalJson must be specified beforehand—with a cyclic item,
 *    canonicalJson will explode; this is a crash, not a readable failure.
 * 2. **Replay is skipped**: no events, no recordings. First compare inputHash before skipping; inconsistency
 *    is a purity violation and this run fails. This comparison is **defensive** (a report's value has already been stuck
 *    in the journal), but it is free, and a deviation here means the whole replay is not reliable—the reader of the results panel should never
 *    see that without knowing.
 * 3. **Limit before storing**: The count or byte count exceeding its limit triggers `ReportCapExceeded`, failing the whole run.
 *    Run-level and not node-level, because `report` returns `void`, there is no place to reject entry.
 * 4. **Write once**: `completed`, no actor field.
 */
export function publishReport(
  state: EngineState,
  siteId: string,
  item: unknown,
  artifactId?: string,
): void {
  if (state.isRunSettled()) return; // and log is not accepted after payment
  const ordinal = state.nextOrdinal(siteId);
  const instance: InstanceRef = { siteId, ordinal };

  const serialized = probeReportItem(state, instance, item);
  if (serialized === undefined) return; // The detection is failRun
  // inputHash intentionally **covers only item**; the label does not enter the hash: the label is the site-level amount, and resume
  // Require the same script bit-for-bit (`script_hash`), so the label for the same (`siteId`, `ordinal`) cannot be changed. add it
  // The only effect of the hash input is that **each item** has a journal, no label, when reporting on resume
  // InputHashMismatch—no benefit once the destructive load shape changes.
  const hash = inputHash(item);

  const recorded = state.journal.getNode(state.runId, siteId, ordinal);
  if (recorded !== undefined) {
    if (recorded.inputHash !== hash) {
      state.failRun(hashMismatch(instance, recorded.inputHash, hash));
      return;
    }
    return; // replay Weight: silently skip over (no event, no repeated append)
  }

  // The label is present: it must have been declared as **Prepared**; check before the upper limit—a label that indicates there is no sign
  // The script is written wrong, not the capacity event; mixing the two will make the error code misleading.
  // failRun does not refuse; the reason and the report's two upper limits are completely the same: void has no refusal return.
  if (artifactId !== undefined && !isDeclaredPreset(state, artifactId)) {
    state.failRun(
      new WorkflowError(
        "ArtifactUndeclared",
        `report() tag "${artifactId}" is not a declared preset artifact ` +
          `(at ${refToString(instance)}). Declare it once at the top of the script, e.g. ` +
          `artifact.chart("${artifactId}", …), before tagging reports with it. Declared presets: ` +
          `${declaredPresetIds(state).join(", ") || "(none)"}.`,
      ),
    );
    return;
  }

  if (!reserveReport(state, instance, serialized)) return;
  state.journal.putNode({
    runId: state.runId,
    siteId,
    ordinal,
    kind: "report",
    inputHash: hash,
    status: "completed",
    result: item,
    // Tagged report indicator in journal projection: each report entry
          // produces a row with kind = report and artifact_id = id.
    ...(artifactId === undefined ? {} : { artifactId }),
  });
  state.record({
    type: "report",
    instance,
    item,
    ...(artifactId === undefined ? {} : { artifactId }),
  });
}

/**
 * report of**Operation period JSON The Guard**(The classified diagnosis of the compilation period is suspenders, Here is belt).
 * return item serialized text; when it cannot be represented failRun and return undefined.
 *
 * Why use `JSON.stringify` rather than `canonicalJson`: canonicalJson is**All functions**and the
 * undefined/The function is silent `"null"`, This is the way it should be entered as Hash,
 * But as a guardian it will put a shortcut item quietly falling in journal.`JSON.stringify` The Ring and bigint
 * to be wrong, undefined/functional/symbol return undefined — both circumstances can be caught into a loud failure.
 *
 * The error code `DriverError` rather than `ReportCapExceeded`: This is not a maximum limit (the maximum limit is the number), but
 * "item not JSON"This contract was destroyed, and the main door of the contract was the compilation of the diagnosis
 * Around the right door (typically `any` the ring created), so it is a contract break and not a capacity event —
 * let `ReportCapExceeded` Only indicate the limit, the reader can act according to the code.
 */
function probeReportItem(
  state: EngineState,
  instance: InstanceRef,
  item: unknown,
): string | undefined {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(item);
  } catch (cause) {
    state.failRun(
      new WorkflowError(
        "DriverError",
        `report() item cannot be serialized to JSON (a cycle or a bigint) at ` +
          `${refToString(instance)}. Report a plain JSON value.`,
        { cause },
      ),
    );
    return undefined;
  }
  if (serialized === undefined) {
    // JSON.stringify Yes undefined / Functional / symbol return undefined.
    state.failRun(
      new WorkflowError(
        "DriverError",
        `report() item is not a JSON value (undefined, a function or a symbol) at ` +
          `${refToString(instance)}. Report a plain JSON value.`,
      ),
    );
    return undefined;
  }
  return serialized;
}

/** report The two upper boundaries (number of lines, single boundaries). any one exceeds failRun and return false. */
function reserveReport(state: EngineState, instance: InstanceRef, serialized: string): boolean {
  const bytes = utf8ByteLength(serialized);
  if (bytes > REPORT_CAPS.maxItemSerializedBytes) {
    state.failRun(
      new WorkflowError(
        "ReportCapExceeded",
        `report() item at ${refToString(instance)} is ${bytes} bytes, over the ` +
          `${REPORT_CAPS.maxItemSerializedBytes}-byte limit. Report a summary instead.`,
      ),
    );
    return false;
  }
  if (state.reportCount() >= REPORT_CAPS.maxItemsPerRun) {
    state.failRun(
      new WorkflowError(
        "ReportCapExceeded",
        `This run already reported ${REPORT_CAPS.maxItemsPerRun} items, the maximum. ` +
          `Report findings, not chatter.`,
      ),
    );
    return false;
  }
  state.countReport();
  return true;
}

/**
 * A string of characters UTF-8 The number of bits ( report The limit of the limit (Use) `TextEncoder`(ECMAScript/WHATWG
 * standard and not `Buffer.byteLength`: The package remains zero node The limitation is the limitation**byth**and not
 * The characters — a Chinese findings the number of characters is only one-third of the byte number, according to the character count will make the upper limit as fictional.
 */
function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}
