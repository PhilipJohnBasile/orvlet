// The draft pre-filled when the center is created via dialog / modified in dialog.
// These are normal user messages: only the draft is pre-filled, not auto-sent; the user then writes what to change / what to build.
// Exception for "promote to global" (buildSavedWorkflowPromotePrompt): it is createSession.firstInput
// **Auto-sent**: it is a complete command rather than just a starting point.

function isZh(locale: string): boolean {
  return locale.toLowerCase().startsWith("zh");
}

/** "Modified in the dialog": only pre-filled, not auto-sent — the user then writes what to change. */
export function buildSavedWorkflowRevisePrompt(input: {
  name: string;
  path: string;
  locale: string;
  scope?: "project" | "global";
}): string {
  // Add a phrase to the full-file "save" scope: "global", letting the model fall back to the same line when saving.
  const globalReminderZh =
    input.scope === "global" ? 'It is a global workflow, retained when stored scope: "global". ' : "";
  const globalReminderEn =
    input.scope === "global" ? 'It is a global workflow; keep scope: "global" when saving. ' : "";
  return isZh(input.locale)
    ? `Please modify the stored workflow ${input.name}"(${input.path}): ${globalReminderZh}`
    : `Please revise the saved workflow "${input.name}" (${input.path}): ${globalReminderEn}`;
}

/** The empty / top column "Created through dialogue": pre-fills a start. */
export function buildSavedWorkflowCreatePrompt(
  locale: string,
  scope?: "project" | "global",
): string {
  if (scope === "global") {
    return isZh(locale)
      ? 'Help me design a workflow and save it as a global workflow (scope: "global") with SaveWorkflow once it works: '
      : 'Help me design a workflow and save it as a global workflow (scope: "global") with SaveWorkflow once it works: ';
  }
  return isZh(locale)
    ? "Help me design a workflow and save it to this project once it works: "
    : "Help me design a workflow and save it to this project once it works: ";
}

/**
 * "Promote to global": summarize the project file into the full instructions of the global file (auto-sent, not pre-filled).
 *
 * Only the name and path are given; the model reads the file itself. The list is determined by the user: read → find the warehouse with references → extract args or leave neutral
 * phrasing → preserve causal structure → SaveWorkflow(scope: "global", name may be changed) → summary; naturally linking the project is fine.
 * "Do not change the original file" is explicit: the two copies stay consistent; the user's own edits are the only fixed limit (unchanged).
 */
export function buildSavedWorkflowPromotePrompt(input: {
  name: string;
  path: string;
  locale: string;
}): string {
  if (isZh(input.locale)) {
    return [
      `Please enter the project workflow that has been saved ${input.name}"(${input.path})The overall workflow is visible to all projects and can be operated in any project, so it can’t rely on anything in the warehouse`,
      "1. Read this document and understand its causal structure (which subactors, what order, what delivery).",
      "2. Find all the places referring to this warehouse: specific routes, commands, directory structure, name agreement, branch names, etc.",
      "3. Take them into `args` Declaration (with an explanation and reasonable default value), or converted into a neutral explanation of a non-dependent item; keep the causal structure unchanged.",
      '4. using SaveWorkflow using scope: "global" The name can be followed, or a more appropriate name can be taken. do not change the original project workflow file.',
      "5. Finally, in a few words, summarize what you summarized and which points were drawn into parameters.",
      "If this workflow is essentially linked to this project and cannot be meaningfully summarized, please explain the reason and stop, not save.",
    ].join("\n");
  }
  return [
    `Promote the saved project workflow "${input.name}" (${input.path}) to a global workflow. Global workflows are visible to every project and can run from any of them, so it must not depend on anything in this repository. Follow these steps:`,
    "1. Read the file and understand its causal structure (which subagents, in what order, with what hand-offs).",
    "2. Find everything that refers to this repository: concrete paths, commands, directory layout, naming conventions, branch names, and so on.",
    "3. Lift those into `args` declarations (with descriptions and sensible defaults) or rewrite them in project-neutral terms, keeping the causal structure intact.",
    '4. Save it with SaveWorkflow using scope: "global". Keep the name or pick a better one. Do not modify the original project workflow file.',
    "5. Finish with a short summary of what you generalized and which points became arguments.",
    "If the workflow is inherently bound to this project and cannot be generalized meaningfully, say why and stop without saving.",
  ].join("\n");
}
