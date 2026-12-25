/** The goal/compact decision was rejected (the gateway captures it as a failed ACK; the message is forwarded to the client). */
export class V4GoalCompactRejectedError extends Error {
  constructor(
    readonly reasonCode:
      | "activeTurn"
      | "compactOperationLock"
      | "restoreWarning"
      | "guard.planGoalMutuallyExclusive"
      | "emptyObjective"
      | "invalidGoalBudget"
      | "invalidCompactMode",
    message: string,
  ) {
    super(message);
    this.name = "V4GoalCompactRejectedError";
  }
}
