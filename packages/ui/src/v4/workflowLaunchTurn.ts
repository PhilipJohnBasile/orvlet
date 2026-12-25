import type {
  ConversationRow,
  TurnHeaderRow,
  UserInputRow,
  WorkflowLaunchMeta,
} from "@orvlet/shared/orvlet-protocol-v4";

/**
 * The center directly starts the rounds in the rewrite.
 *
 * Start the data turnHeader Priority (live projection authority), returning to the same user visible line (cold recovery) hydration Also written
 * userInput when the data is present workflowLaunch user to **not**
 * viewing the entrance — the original text is oriented to the model
 * Regular English word, rounded run The card is present; both are absent
 * Return to normal rendering (the word becomes a bubble).
 */
export function resolveWorkflowLaunchMeta(
  header: TurnHeaderRow | undefined,
  userInputs: readonly UserInputRow[],
): WorkflowLaunchMeta | undefined {
  if (header?.origin !== "workflowLaunch") return undefined;
  return (
    header.workflowLaunch ??
    userInputs.find((row) => row.workflowLaunch !== undefined)?.workflowLaunch
  );
}

/** Starting the user line: when metadata is present, the run card displays it, and neither the entrance nor the flow is visible. */
export function isWorkflowLaunchUserInputRow(row: ConversationRow): boolean {
  return row.kind === "userInput" && row.origin === "workflowLaunch";
}
