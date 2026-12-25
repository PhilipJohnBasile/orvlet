// ============================================================
// A three-sentence snapshot for the model
// ============================================================
//
// The tool response is one of three readers (the other two are final notifications and `GetWorkflowRun`); all three push the model to the same
// The next step: **edit that document**. There is only one thing here—knowing which script it lands on, after diagnosing the line and NOTE
// How to write. `CreateWorkflow` and `AmendWorkflow` share it, because "change it again" and `path` are returned by both tools
// It is the same word, but it is split into two words.
//
// When the document is unknown (a project where the draft cannot be written down), there is no word here: the caller retains the old, pre-change document, and the model is still reading
// "Improve the script once more."

import type { CreateWorkflowDiagnostic } from "@orvlet/contracts";

/**
 * The file identity shown on the model page. `kind` affects only one word: `draft` means **the tool wrote** the copy (saved at"),
 * `path` is the document the model itself supplied ("the script file is") — for a document that already existed, saying "save"
 * makes it look as if the tool merely moved it.
 */
export interface WorkflowScriptLocation {
  kind: "draft" | "path";
  /** The model-facing representation (workspace-relative or absolute), as returned by `describeWorkflowScriptPath` and count. */
  described: string;
  /** The original → file line mapping; no data maps to 0. */
  lineOffset: number;
}

/**
 * The diagnostic is model-facing. The location is written as `{path}:L{line}:C{column} {message}`; the numbers are **file** numbers—
 * These numbers can be pasted directly into the document when `Edit` is used. Without a document, it returns the `L:C` form (the original text line).
 *
 * In the output, `diagnostics` groups and display are **not** updated by the change: the transcript image is the original text, and the original line is its coordinates.
 */
export function formatWorkflowDiagnosticLines(
  diagnostics: readonly CreateWorkflowDiagnostic[],
  location: WorkflowScriptLocation | undefined,
): string[] {
  if (location === undefined) {
    return diagnostics.map(
      (diagnostic) => `L${diagnostic.line}:C${diagnostic.column} ${diagnostic.message}`,
    );
  }
  return diagnostics.map(
    (diagnostic) =>
      `${location.described}:L${diagnostic.line + location.lineOffset}:C${diagnostic.column} ${diagnostic.message}`,
  );
}

/**
 * Not written, and the script has documents NOTE (The Union and `path` The last half phrase is the purpose of all this character:
 * **Do not write the script again**.
 */
export function workflowScriptFileNote(location: WorkflowScriptLocation): string {
  const where =
    location.kind === "draft"
      ? `The script is saved at ${location.described}.`
      : `The script file is ${location.described}.`;
  return `NOTE: The workflow was NOT executed. ${where} Edit that file in place and resubmit with \`path: "${location.described}"\` — do not paste the script inline again.`;
}

/**
 * No, the source is saved at the time NOTE is defined. There are two things to say: this copy is **which definition was copied** (the model knows this
 * change is a copy, not the definition), and changing the definition itself goes through `SaveWorkflow`. To reiterate—the copy has metadata blocks,
 * the declaration is still there, so a `path` submission will also test them.
 */
export function workflowSavedDraftNote(options: {
  savedName: string;
  savedPath: string;
  draft: string;
}): string {
  return `NOTE: The workflow was NOT executed. A working copy of the saved workflow '${options.savedName}' (${options.savedPath}) was written to ${options.draft}. Edit that copy in place and resubmit with \`path: "${options.draft}"\` (pass its \`args\` again); to change the saved definition itself, use SaveWorkflow.`;
}

/** After a successful start, add a sentence: the next modification begins by editing this file. */
export function workflowLaunchedScriptSentence(location: WorkflowScriptLocation): string {
  const where =
    location.kind === "draft"
      ? `The script is saved at ${location.described}`
      : `The script file is ${location.described}`;
  return ` ${where}; to revise it later, edit that file and pass \`path\` to AmendWorkflow.`;
}

/** Add a sentence after a successful reboot start (rebooting again remains the same action). */
export function workflowAmendedScriptSentence(location: WorkflowScriptLocation): string {
  return ` The revision's script is at ${location.described}; edit it there for a further revision.`;
}
