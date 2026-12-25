// Where Orvlet's Herd socket API lives and how a program finds it (specs/herd.md, "Socket API").
// Each Local Host serves `herd-<pid>.sock` with its token in `herd-<pid>.token` inside the private
// folder `<Orvlet data>/herd/`. A terminal started while the socket is on gets the socket path and
// its own pane id in its environment.
import { join } from "node:path";

export const HERD_SOCKET_ENV = "ORVLET_HERD_SOCKET";
export const HERD_PANE_ID_ENV = "ORVLET_HERD_PANE_ID";

/**
 * herdr's own pane variables (specs/herd.md, "herdr-compatible reports"). A terminal started while
 * the report-only herdr-compatible socket is on gets these, so herdr's agent integrations report
 * to Orvlet's pane the way they report to a herdr pane.
 */
export const HERDR_ENV_FLAG = "HERDR_ENV";
export const HERDR_SOCKET_PATH_ENV = "HERDR_SOCKET_PATH";
export const HERDR_PANE_ID_ENV = "HERDR_PANE_ID";
export const HERDR_WORKSPACE_ID_ENV = "HERDR_WORKSPACE_ID";

/** `<data base>/.orvlet/herd`, with the data base from `ORVLET_DATA_BASE_DIR` or the home folder. */
export function herdSocketFolder(env: NodeJS.ProcessEnv, home: string): string {
  const base = env.ORVLET_DATA_BASE_DIR?.trim() || env.HOME?.trim() || home;
  return join(base, ".orvlet", "herd");
}

/** The token file next to a Herd socket. */
export function herdTokenPathFor(socketPath: string): string {
  return socketPath.replace(/\.sock$/u, ".token");
}

/**
 * Text from a pane report or a pane listing without control characters or terminal escape sequences
 * (specs/herd.md, "herdr-compatible reports"): OSC/DCS/SOS/PM/APC strings, CSI sequences, other ESC
 * sequences and C0/C1 controls are removed; tab, newline and carriage return become spaces.
 */
export function stripTerminalControls(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b[\]PX^_][\s\S]*?(?:\u0007|\u001b\\|$)/gu, "")
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b[ -/]*[0-~]?/gu, "")
      .replace(/[\t\n\r]/gu, " ")
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "")
      // Bidirectional controls, zero-width and directional marks, BOM, line/paragraph separators
      // and lone surrogates (paired surrogates are one code point under the `u` flag and stay).
      .replace(/[\u202a-\u202e\u2066-\u2069\u061c\u200b-\u200f\ufeff\u2028\u2029\ud800-\udfff]/gu, "")
  );
}
