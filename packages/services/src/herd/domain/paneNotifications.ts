// Bounded incremental parser for the status-bearing terminal notifications specified in
// specs/herd.md. Notification bodies are untrusted and never leave this pure parser as text.
// It also decodes OSC 7501 program status reports (specs/program-status-osc7501.md) through the
// shared validating codec, and notices new shell prompts (OSC 133;A).
import { parseProgramStatus, type ProgramStatusReport } from "@orvlet/shared/program-status";

export type PaneNotificationStatus = "blocked" | "done";

const ESC = "\u001b";
const BEL = "\u0007";
const MAX_OSC_BODY_LENGTH = 4096;
const APPROVAL_MESSAGE = "Orvlet: approval needed.";
const FINISHED_MESSAGE = "Orvlet: the turn finished.";

type ParserState = "text" | "osc" | "discard";

function statusForMessage(message: string): PaneNotificationStatus | null {
  if (message === APPROVAL_MESSAGE) return "blocked";
  if (message === FINISHED_MESSAGE) return "done";
  return null;
}

function statusForOsc(body: string): PaneNotificationStatus | null {
  const separator = body.indexOf(";");
  if (separator < 0) return null;
  const code = body.slice(0, separator);
  const data = body.slice(separator + 1);

  if (code === "9") {
    // OSC 9;4 is progress (including its abbreviated clear form), not a notification.
    if (!data || data === "4" || data.startsWith("4;")) return null;
    return statusForMessage(data);
  }

  if (code === "99") {
    // Kitty OSC 99: metadata;payload. The payload kind defaults to title.
    const payloadSeparator = data.indexOf(";");
    if (payloadSeparator < 0) return null;
    const metadata = data.slice(0, payloadSeparator);
    const payload = data.slice(payloadSeparator + 1);
    if (!payload) return null;
    const payloadKind = metadata
      .split(":")
      .find((field) => field.startsWith("p="))
      ?.slice(2);
    if (payloadKind !== undefined && payloadKind !== "title" && payloadKind !== "body") return null;
    return statusForMessage(payload);
  }

  if (code === "777" && data.startsWith("notify;")) {
    const payload = data.slice("notify;".length);
    if (!payload) return null;
    const separator = payload.indexOf(";");
    // OSC 777's two-field form is notify;title;body. A one-field form has only a body.
    return statusForMessage(separator < 0 ? payload : payload.slice(separator + 1));
  }

  return null;
}

/**
 * Incrementally reads OSC notifications from new PTY data. It retains at most one bounded OSC
 * body across chunks, ignores malformed/oversized strings until their terminator, and emits only
 * the two fixed Orvlet status messages. It does not retain or return arbitrary notification text.
 */
export interface PaneNotificationParserOptions {
  /** A valid OSC 7501 report; invalid ones never arrive here. */
  onProgramStatus?(report: ProgramStatusReport): void;
  /** A new shell prompt began (OSC 133;A). */
  onPrompt?(): void;
}

export class PaneNotificationParser {
  constructor(private readonly options: PaneNotificationParserOptions = {}) {}

  /** The status of a finished OSC body; program status and prompt marks go to their callbacks. */
  private finish(body: string): PaneNotificationStatus | null {
    if (body.startsWith("7501;")) {
      const report = parseProgramStatus(body.slice("7501;".length));
      if (report) this.options.onProgramStatus?.(report);
      return null;
    }
    if (body === "133;A" || body.startsWith("133;A;")) {
      this.options.onPrompt?.();
      return null;
    }
    return statusForOsc(body);
  }

  private state: ParserState = "text";
  private textEscapePending = false;
  private oscEscapePending = false;
  private oscBody = "";

  push(chunk: string): PaneNotificationStatus[] {
    const statuses: PaneNotificationStatus[] = [];
    for (const character of chunk) {
      if (this.state === "text") {
        if (this.textEscapePending) {
          this.textEscapePending = false;
          if (character === "]") {
            this.state = "osc";
            this.oscBody = "";
            this.oscEscapePending = false;
          } else if (character === ESC) {
            this.textEscapePending = true;
          }
        } else if (character === ESC) {
          this.textEscapePending = true;
        }
        continue;
      }

      if (this.state === "discard") {
        if (this.oscEscapePending) {
          this.oscEscapePending = false;
          if (character === "\\" || character === BEL) this.state = "text";
          else if (character === ESC) this.oscEscapePending = true;
        } else if (character === BEL) {
          this.state = "text";
        } else if (character === ESC) {
          this.oscEscapePending = true;
        }
        continue;
      }

      if (this.oscEscapePending) {
        this.oscEscapePending = false;
        if (character === "\\") {
          const status = this.finish(this.oscBody);
          if (status) statuses.push(status);
          this.state = "text";
          this.oscBody = "";
        } else if (character === BEL) {
          // An embedded ESC makes the payload malformed; the BEL still ends the string.
          this.state = "text";
          this.oscBody = "";
        } else {
          this.state = "discard";
          this.oscBody = "";
          if (character === ESC) this.oscEscapePending = true;
        }
        continue;
      }

      if (character === BEL) {
        const status = this.finish(this.oscBody);
        if (status) statuses.push(status);
        this.state = "text";
        this.oscBody = "";
      } else if (character === ESC) {
        this.oscEscapePending = true;
      } else if (this.oscBody.length < MAX_OSC_BODY_LENGTH) {
        this.oscBody += character;
      } else {
        this.state = "discard";
        this.oscBody = "";
        if (character === ESC) this.oscEscapePending = true;
      }
    }
    return statuses;
  }

  dispose(): void {
    this.state = "text";
    this.textEscapePending = false;
    this.oscEscapePending = false;
    this.oscBody = "";
  }
}
