/**
 * Compile-time signature of `phase("…")`.
 *
 * Two rules, same reason — **the label must state clearly what it means before submission**. The name is the compile-time
 * phase set displayed in the confirmation window (the same position as `world.run`'s cmd: an object whose name is only formed at runtime cannot be displayed;
 * the call must be a standalone statement, because the label means "from here to the end of the block"; one left on an initiator/
 * condition/ternary arm has no indicable range — **location diagnosis** instead of a runtime-end refusal: teaching writing happens
 * on the cheap side.
 *
 * No name escaping (`const p = phase`) is allowed here — `phase` is a facade function declaration; facade-misuse
 * is rejected by pass 1 at any non-direct call site.
 */

import ts from "typescript";
import type { CompileDiagnostic, ScriptLoc, WorkflowProgram } from "../compiler/compile.js";
import type { SiteTable } from "./sites.js";

/** Phase identification codes (9001 = facade-siting, 9002 = schema, 9003 = world-run, etc.). */
export const PHASE_MARKER_CODE = 9004;

const LITERAL_MESSAGE =
  'phase()\'s argument must be a compile-time string literal ("gate" or a no-substitution ' +
  "template): the script's phase names are fixed when it is submitted, because they label " +
  "the graph the user confirms before anything runs. Write the name inline — a name that " +
  "only exists at run time cannot be drawn.";

const EMPTY_MESSAGE =
  'phase("") has no name to show: the phase label is what the confirmation graph draws. ' +
  'Give the group a word ("preflight", "gate", "wrap-up"), or drop the marker — a script ' +
  "with no markers is perfectly legal and is drawn step by step.";

const STATEMENT_MESSAGE =
  'phase("…") must stand alone as its own statement. The marker claims the rest of the block ' +
  "it stands in, so one in expression position (a variable initializer, an argument, a " +
  "ternary arm) has no rest-of-block to claim. Put the call on its own line at the head of " +
  "the steps it names.";

/**
 * The analysis phase is read-only (it does not write `analyzeWorkflowScript` or misuse the
 * associated world.run processes).
 *
 * A diagnostic can be emitted at two points at once (`const x = phase(bad)`); both are reported together, so the author can see at a glance what needs to change.
 */
export function collectPhaseMarkerDiagnostics(
  workflow: WorkflowProgram,
  table: SiteTable,
): CompileDiagnostic[] {
  const diagnostics: CompileDiagnostic[] = [];
  const push = (loc: ScriptLoc, message: string): void => {
    diagnostics.push({ code: PHASE_MARKER_CODE, column: loc.column, line: loc.line, message });
  };

  for (const marker of table.phases) {
    // The diagnostic names **the expression at issue** (without pointing back to the call site): the author must change that place.
    const nameLoc =
      marker.nameExpr === undefined
        ? marker.loc
        : workflow.toScriptLoc(marker.nameExpr.getStart(workflow.scriptFile));
    if (marker.name === undefined) {
      push(nameLoc, LITERAL_MESSAGE);
    } else if (marker.name.trim() === "") {
      push(nameLoc, EMPTY_MESSAGE);
    }
    if (!ts.isExpressionStatement(marker.call.parent)) {
      push(marker.loc, STATEMENT_MESSAGE);
    }
  }
  return diagnostics;
}
