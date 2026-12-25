import { TERMINAL_MAX_WAIT_MS } from "@orvlet/contracts";

export const TERMINAL_TOOL_TIMEOUT_MS = TERMINAL_MAX_WAIT_MS + 15_000;
export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 30;
export const DEFAULT_START_WAIT_MS = 5_000;
export const DEFAULT_WAIT_MS = 2_000;
export const INVALID_PATTERN_CODE = 1;
export const MISSING_INPUT_CODE = 2;
export const MAX_MODEL_BYTES = 24 * 1024;

export const START_DESCRIPTION = [
  "Start an interactive program in a pseudo-terminal and keep it running, for programs that need a terminal or ask questions: REPLs (python3, node), prompts (npm init, psql), installers.",
  "Returns a terminal_id and the output so far. Then use TerminalWrite to type answers, TerminalRead to wait for more output, and TerminalClose when done.",
  "Use Bash instead for commands that just run and finish.",
  "Output is plain text (TERM=dumb, no colors). Use wait_for with a regular expression that matches the prompt you expect, for example '>>> $'.",
  "The session runs in the command sandbox like Bash. Stop it with TerminalClose when you no longer need it.",
].join(" ");

export const WRITE_DESCRIPTION = [
  "Type into a terminal started with TerminalStart and return the new output.",
  "input is typed and Enter is pressed (set submit false to leave the line open). Use key for special keys such as ctrl-c or ctrl-d.",
  "Each write asks the user unless a rule allows it. Use wait_for to wait for the next prompt.",
].join(" ");

export const READ_DESCRIPTION =
  "Return output a terminal printed since the last call, waiting up to timeout_ms (or until wait_for matches). Read-only.";

export const CLOSE_DESCRIPTION =
  "End a terminal session: stops the program and everything it started, and returns the remaining output and the exit status.";

export const LIST_DESCRIPTION =
  "List the terminal sessions you started in this session: each one's terminal_id, whether it is running, exited or stopped, when it started and its command. Output is not included (use TerminalRead). Close one with TerminalClose.";

/** The entries; registered for sessions whose execution port has interactive terminals. */
