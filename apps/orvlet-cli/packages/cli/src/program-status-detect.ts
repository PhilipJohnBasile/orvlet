// Whether the interactive CLI reports its state with OSC 7501 (specs/program-status-osc7501.md).
// Decided once, before the TUI takes the terminal: ORVLET_PROGRAM_STATUS=1|0 decides outright;
// otherwise only a real terminal outside tmux/screen that answers the support query qualifies.
// The query is followed by primary device attributes so an unsupporting terminal answers at once.
import { PROGRAM_STATUS_QUERY } from "@orvlet/shared/program-status";

export const PROGRAM_STATUS_DETECT_TIMEOUT_MS = 300;
const DEVICE_ATTRIBUTES_QUERY = "\u001b[c";
// eslint-disable-next-line no-control-regex -- Terminal replies are escape sequences.
const SUPPORT_REPLY = /\u001b\]7501;\?/u;
// eslint-disable-next-line no-control-regex -- Terminal replies are escape sequences.
const DEVICE_ATTRIBUTES_REPLY = /\u001b\[\?[0-9;]*c/u;

interface DetectInput {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown; isRaw?: boolean };
  stdout: NodeJS.WritableStream & { isTTY?: boolean };
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/** The decision without asking the terminal, or undefined when the terminal must be asked. Pure. */
export function programStatusPreference(env: NodeJS.ProcessEnv, tty: boolean): boolean | undefined {
  const override = env.ORVLET_PROGRAM_STATUS?.trim();
  if (override === "1") return true;
  if (override === "0") return false;
  if (!tty || env.TMUX || env.STY || env.TERM === "dumb") return false;
  return undefined;
}

/** Reads the terminal's answer: true for a 7501 reply, false for device attributes first or none. */
export async function detectProgramStatusSupport(input: DetectInput): Promise<boolean> {
  const tty = Boolean(input.stdin.isTTY && input.stdout.isTTY && input.stdin.setRawMode);
  const preference = programStatusPreference(input.env, tty);
  if (preference !== undefined) return preference;
  const stdin = input.stdin;
  const wasRaw = stdin.isRaw === true;
  return await new Promise<boolean>((resolve) => {
    let buffer = "";
    let settled = false;
    const finish = (supported: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdin.removeListener("data", onData);
      try {
        stdin.setRawMode?.(wasRaw);
      } catch {
        // The terminal went away; nothing to restore.
      }
      stdin.pause();
      resolve(supported);
    };
    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("latin1");
      if (buffer.length > 4096) buffer = buffer.slice(-4096);
      const support = buffer.search(SUPPORT_REPLY);
      const attributes = buffer.search(DEVICE_ATTRIBUTES_REPLY);
      if (support >= 0 && (attributes < 0 || support < attributes)) finish(true);
      else if (attributes >= 0) finish(false);
    };
    const timer = setTimeout(() => finish(false), input.timeoutMs ?? PROGRAM_STATUS_DETECT_TIMEOUT_MS);
    try {
      stdin.setRawMode?.(true);
      stdin.on("data", onData);
      stdin.resume();
      input.stdout.write(PROGRAM_STATUS_QUERY + DEVICE_ATTRIBUTES_QUERY);
    } catch {
      finish(false);
    }
  });
}
