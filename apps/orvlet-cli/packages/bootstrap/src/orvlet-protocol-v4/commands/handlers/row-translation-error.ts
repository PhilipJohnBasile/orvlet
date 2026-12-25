// Kept apart from fork-edit-retry.ts so other command handlers import it without an import cycle.
/** Row target → messageId mapping failed (no assistant to point at / entity not yet created / not projected into the session). */
export class V4RowTranslationError extends Error {
  readonly reasonCode = "fault.command.executionFailed";

  constructor(command: string, targetRowId: number) {
    super(`${command} targetRowId ${targetRowId} Unable to analyze transcript messageId`);
    this.name = "V4RowTranslationError";
  }
}
