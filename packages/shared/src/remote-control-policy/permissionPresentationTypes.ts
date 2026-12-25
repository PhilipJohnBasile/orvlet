// The shapes of a described tool approval request (see permissionPresentation.ts). They live in this
// leaf module so the per-family describers import them without an import cycle.

export interface PermissionMessage {
  id: string;
  values?: Record<string, string | number>;
}

export type PermissionTargetKind =
  | "keys"
  | "text"
  | "command"
  | "url"
  | "file"
  | "query"
  | "app"
  | "step"
  | "tool"
  | "program"
  | "process"
  | "expression"
  | "host"
  | "menu"
  | "actions";

export interface PermissionTarget {
  kind: PermissionTargetKind;
  /** Label message, for example "Command" or "Site". */
  label: PermissionMessage;
  value: string;
}

export interface PermissionPresentation {
  /** Stable category, used for icons and tests. */
  category:
    | "shell"
    | "browser"
    | "webFetch"
    | "webSearch"
    | "fileWrite"
    | "fileRead"
    | "secretRead"
    | "pluginChange"
    | "networkAccess"
    | "sandboxEscalation"
    | "artifactReview"
    | "computerUse"
    | "debug"
    | "mobileDevice" | "appControl"
    | "accountConnector"
    | "subagent"
    | "skill"
    | "mcp"
    | "routine"
    | "other";
  /** Short action, for example "Run a shell command". */
  action: PermissionMessage;
  /** Panel and notification title, for example "Allow Orvlet to run a shell command?". */
  title: PermissionMessage;
  /** Why Orvlet asks before this runs. */
  risk: PermissionMessage;
  /** The exact subject (command, URL, file or app) when the input carries one. */
  targets: PermissionTarget[];
  /** Model-written description of the step, when the tool input carries one. */
  stepDescription?: string;
  /** Full code for code-running tools such as the browser step; shown on demand. */
  code?: string;
  /** Message ids of the disclosure for `code` when it is not code (for example a full message). */
  codeToggle?: { show: string; hide: string };
  /** App a Computer Use action targets, used to name the per-app project rule. */
  app?: string;
  /** A request that always asks, such as a Computer Use key combo that can quit or delete. */
  highRisk?: boolean;
  /** An extra warning shown under the risk line, such as an approval that reaches the whole Mac. */
  warning?: PermissionMessage;
  /** Simulator UDID, emulator serial or AVD a device tool action targets (its per-device rule). */
  device?: string;
  /** SaveRoutine and RunRoutine: every step in full (specs/routines.md). */
  routine?: PermissionRoutineDetails;
}

export interface PermissionRoutineStep {
  /** Position in the saved routine. */
  number: number;
  /** The recorded step number, when a subset was saved. */
  recordedStep?: number;
  tool: string;
  /** Every input field in full: complete code, all typed text. */
  fields: Array<{ name: string; value: string }>;
  status: "saved" | "kept" | "withheld" | "refused";
  reason?: string;
  /** Browser steps: literals kept (with the value as saved) and withheld (by kind only). */
  literals?: Array<{ status: "kept" | "redacted" | "withheld"; text: string }>;
}

export interface PermissionRoutineDetails {
  mode: "save" | "run";
  name: string;
  overwrites: boolean;
  steps: PermissionRoutineStep[];
}
