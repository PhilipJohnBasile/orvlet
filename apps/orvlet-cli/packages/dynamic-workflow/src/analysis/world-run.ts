/**
 * Compile-time collection of orders for world.run.
 *
 * `world.run`'s authorization is **approved + blocked**: cmd must be a compile-time string literal, so the script's command set is
 * a closed collection before submission — the window shows it, and the driver re-examines it when it runs. A cmd formed at runtime
 * has no displayable authorization object, so it is location diagnosis rather than runtime refusal (teaching writing happens on the cheap side,
 * and the facade call-site rules are the same).
 *
 * Only the first point matters: the args group and opts are allowed to carry runtime values (the requested product value in args is the data-side
 * source; what is blocked is "which command to run", not "what to run it with".
 */

import ts from "typescript";
import type { CompileDiagnostic, WorkflowProgram } from "../compiler/compile.js";
import type { SiteTable } from "./sites.js";

/** Diagnostic codes for world.run that are not literal cmd (9001 = facade-siting, 9002 = schema, and so on). */
export const WORLD_RUN_LITERAL_CODE = 9003;

export interface WorldRunCommands {
  /** Snapshot statement command set: dedupe, dictionary order (the confirmation window and driver share the same form). */
  commands: string[];
  /** Diagnostics for non-literal cmd locations; a non-literal or script cannot be submitted. */
  diagnostics: CompileDiagnostic[];
}

/**
 * The command set collected from the site table for world.run. cmd must be a hole-free literal (`"lean"` or
 * `` `lean` `` — `ts.isStringLiteralLike` covers both; a template with holes and an arbitrary expression are rejected).
 */
export function collectWorldRunCommands(
  workflow: WorkflowProgram,
  table: SiteTable,
): WorldRunCommands {
  const commands = new Set<string>();
  const diagnostics: CompileDiagnostic[] = [];
  for (const site of table.worldReads) {
    if (site.op !== "run") continue;
    const cmd = site.args[0];
    if (cmd !== undefined && ts.isStringLiteralLike(cmd)) {
      commands.add(cmd.text);
      continue;
    }
    // Error count (for a missing cmd) is stopped first by the type check: reaching here with a missing one means the call site should not even compile,
    // But diagnostic collection should not rely on this assumption — reporting by location is better, with one extra positionable error.
    const loc = cmd === undefined ? site.loc : workflow.toScriptLoc(cmd.getStart());
    diagnostics.push({
      code: WORLD_RUN_LITERAL_CODE,
      column: loc.column,
      line: loc.line,
      message:
        "world.run's first argument must be a compile-time string literal (\"lean\" or a " +
        "no-substitution template): the script's command set is shown to the user at " +
        "confirmation and only those commands are executable. Move the command name out of " +
        "the variable/template, and put runtime values in the args array instead.",
    });
  }
  return { commands: [...commands].sort(), diagnostics };
}
