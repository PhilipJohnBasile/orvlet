// The validation error of automation event triggers (specs/automation-triggers.md).
export class InvalidAutomationEventTriggerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidAutomationEventTriggerError";
  }
}
