export const PROJECTION_EVENT_COMMIT_TIMEOUT_MS = 25_000;

/** detached subagent child When there is no subscriber, publisher by low frequency tick Long retention before release. */
export const DETACHED_CHILD_PUBLISHER_GRACE_MS = 120_000;

export class ProjectionEventCommitWaitError extends Error {
  constructor(
    readonly reasonCode:
      | "fault.projectionEventCommit.aborted"
      | "fault.projectionEventCommit.applyFailed"
      | "fault.projectionEventCommit.disposed"
      | "fault.projectionEventCommit.gatewayDisposed"
      | "fault.projectionEventCommit.rehydrated"
      | "fault.projectionEventCommit.timeout",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProjectionEventCommitWaitError";
  }
}

/** The host executor Remove this error to the unconnected command → ACK failed fault.notImplemented. */
export class V4CommandNotImplementedError extends Error {
  constructor(type: string) {
    super(`v4 command not implemented in M3: ${type}`);
    this.name = "V4CommandNotImplementedError";
  }
}

/**
 * Commandment handler of noop Transitional transition (the equivalent transition) ACK You must be told goodbye.”
 * handler Ordination is not possible (for example, switchModelConfig/switchCollaborationMode in fate
 * runtime when the current value is thrown, gateway shoted by ACK status="noop" + reasonCode —
 * Differentiates whether the setting is in effect versus what value was applied.
 */
export class V4CommandNoopError extends Error {
  constructor(
    readonly reasonCode: string,
    message?: string,
  ) {
    super(message ?? `v4 command is a no-op (${reasonCode})`);
    this.name = "V4CommandNoopError";
  }
}
