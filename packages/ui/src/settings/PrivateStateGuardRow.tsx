import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";

/**
 * Settings → Command sandbox → this project → Protect Orvlet's credentials (specs/command-sandbox.md,
 * "Private-state guard in Full access"). On by default; turning it off needs a confirmation that
 * names what breaks under the guard and says the command-line check still applies. Only the opt-out
 * is stored; the project's sandbox policy is not copied.
 */
export const PRIVATE_STATE_GUARD_OFF_CONFIRMATION =
  "Shell commands the agent runs here could then read Orvlet's saved credentials, server tokens and keys whenever the command-line check does not recognize the path. Only do this if a tool you need fails under the guard: swift build without --disable-sandbox, xcodebuild, and Electron or Chromium test runners, which sandbox themselves and cannot run inside another sandbox. The command-line check still refuses commands that name those files.";

export function PrivateStateGuardRow({
  projectName,
  on,
  disabled,
  onChange,
}: {
  projectName: string;
  /** The guard applies to this project now. */
  on: boolean;
  disabled: boolean;
  /** Stores the opt-out (true) or removes it (false). */
  onChange: (optOut: boolean) => Promise<void>;
}) {
  const confirm = useConfirmDialog();
  return (
    <SwitchRow
      label="Protect Orvlet's credentials"
      description="On macOS, shell commands the agent runs can never read or change Orvlet's saved credentials, server tokens or its sandbox settings, even with Full access. Tools that start their own sandbox (swift build without --disable-sandbox, xcodebuild, Electron or Chromium test runners) fail while this is on."
      checked={on}
      disabled={disabled}
      testId="settings-command-sandbox-project-private-state-guard"
      onChange={(checked) => {
        if (checked) return onChange(false);
        return (async () => {
          const confirmed = await confirm({
            title: `Turn off the private-state guard for ${projectName}?`,
            description: PRIVATE_STATE_GUARD_OFF_CONFIRMATION,
            confirmLabel: "Turn off",
          });
          if (confirmed) await onChange(true);
        })();
      }}
    />
  );
}
