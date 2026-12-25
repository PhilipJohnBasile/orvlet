// ACP session modes mapped onto Orvlet's permission modes (specs/acp.md, "Modes").
import { AcpError, AcpErrorCode, type AcpSessionMode, type AcpSessionModeState } from "./protocol.js";

export type AcpModeId = "build" | "edit" | "plan" | "yolo";

const MODES: readonly (AcpSessionMode & { id: AcpModeId })[] = [
  {
    id: "build",
    name: "Ask before changes",
    description: "Orvlet asks before editing files or running commands that change things.",
  },
  {
    id: "edit",
    name: "Edit automatically",
    description: "Orvlet edits files in the project without asking; other actions still ask.",
  },
  {
    id: "plan",
    name: "Plan",
    description: "Orvlet explores and proposes a plan without making changes.",
  },
  {
    id: "yolo",
    name: "Full access",
    description: "Orvlet runs every tool without asking. Hard denies and the sandbox still apply.",
  },
];

/** The runtime's execution state as the ACP server reads it. */
export interface AcpRuntimeModeState {
  mode: string;
  planEnabled: boolean;
}

export function currentAcpModeId(state: AcpRuntimeModeState): AcpModeId {
  if (state.planEnabled) return "plan";
  if (state.mode === "edit" || state.mode === "yolo") return state.mode;
  return "build";
}

export function acpModeState(
  state: AcpRuntimeModeState,
  allowClientFullAccess: boolean,
): AcpSessionModeState {
  return {
    currentModeId: currentAcpModeId(state),
    availableModes: MODES.filter((mode) => mode.id !== "yolo" || allowClientFullAccess).map(
      (mode) => ({ ...mode }),
    ),
  };
}

/**
 * The execution-state patch for a mode the client selected. Full access is accepted only when the
 * user's ACP setting allows it; `plan` keeps the base permission mode.
 */
export function executionStateForAcpMode(
  modeId: string,
  allowClientFullAccess: boolean,
): { mode?: string; planEnabled: boolean } {
  switch (modeId) {
    case "build":
    case "edit":
      return { mode: modeId, planEnabled: false };
    case "plan":
      return { planEnabled: true };
    case "yolo":
      if (!allowClientFullAccess)
        throw new AcpError(
          AcpErrorCode.InvalidParams,
          "Full access is not allowed for ACP clients. Set allowClientFullAccess in ~/.orvlet/cli/acp.json to allow it.",
        );
      return { mode: "yolo", planEnabled: false };
    default:
      throw new AcpError(AcpErrorCode.InvalidParams, `Unknown mode: ${modeId}`);
  }
}

/** Every ACP session starts in Ask before changes; it never inherits Full access or `auto`. */
export function needsStartModeReset(state: AcpRuntimeModeState): boolean {
  return state.mode !== "build" || state.planEnabled;
}
