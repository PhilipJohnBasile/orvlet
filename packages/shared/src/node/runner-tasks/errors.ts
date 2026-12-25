// Refusals and failures of runner tasks (specs/cloud-runner-sessions.md). The message is the English
// sentence the CLI prints and the desktop shows; `exitCode` is what `orvlet env` exits with.
export class RunnerTaskError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "RunnerTaskError";
    this.exitCode = exitCode;
  }
}
