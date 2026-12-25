// `/permissions [profile]` (ledger row 1761, specs/tui-v537-cli-refresh.md): applies a permission
// profile directly, without a picker, or lists them. A profile is one of the switchable modes
// (`plan`, `build`, `edit`, `yolo`) or its descriptive alias; an unknown word is answered with the
// valid ones. Switching goes through the same `setMode` as `/mode`.
import type { TuiSubmitPromptResult } from "@orvlet/tui";
import { isSwitchableCommandCenterMode } from "../modes.js";
import type { CommandCenterDeps, SwitchableCommandCenterMode } from "../types.js";

const PROFILES: ReadonlyArray<{ mode: SwitchableCommandCenterMode; alias: string; summary: string }> = [
  { mode: "plan", alias: "read-only", summary: "inspect the code and present a plan before editing" },
  { mode: "build", alias: "ask", summary: "ask before each file changes" },
  { mode: "edit", alias: "auto-edit", summary: "edit selected or relevant files automatically" },
  { mode: "yolo", alias: "full-access", summary: "edit and run commands with fewer confirmations" },
];

export function formatPermissionProfiles(): string {
  return PROFILES.map((profile) => `${profile.mode} (${profile.alias})`).join(", ");
}

export async function handlePermissionsCommand(args: string, deps: CommandCenterDeps): Promise<TuiSubmitPromptResult> {
  const current = deps.getMode?.() ?? "build";
  const requested = args.trim().toLowerCase();
  if (requested.length === 0) {
    return {
      mode: current,
      response: [
        `Current permission profile: ${current}.`,
        ...PROFILES.map((profile) => `- ${profile.mode} (${profile.alias}): ${profile.summary}`),
        "Use /permissions <profile> to switch.",
      ].join("\n"),
    };
  }
  const profile = PROFILES.find((entry) => entry.mode === requested || entry.alias === requested);
  if (!profile || !isSwitchableCommandCenterMode(profile.mode)) {
    return {
      mode: current,
      response: `Unknown permission profile: ${args.trim()}. Valid profiles: ${formatPermissionProfiles()}.`,
      exitCode: 1,
    };
  }
  if (!deps.setMode) {
    return { mode: current, response: "Permission switching is not available in this client.", exitCode: 1 };
  }
  const next = await deps.setMode(profile.mode);
  return { mode: next, response: `Permission profile switched to ${next} (${profile.alias}).` };
}
