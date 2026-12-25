// Settings → Privacy & network → Touch ID for SSH keys (specs/touch-id-ssh-auth.md). Off by default;
// shows where the gating agent listens and the lines to use it. Orvlet never edits ~/.ssh.
import { useCallback, useEffect, useState } from "react";
import {
  SSH_TOUCH_ID_MAX_SELECTED_KEYS,
  sshTouchIdAgentConfigLines,
  type SshAgentKeyList,
  type SshTouchIdAgentStatus,
} from "@orvlet/shared";
import { Checkbox } from "@/components/ui/checkbox.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SshSecureEnclaveKeysPanel } from "@/settings/SshSecureEnclaveKeysPanel.js";

/** Which windows a change applies to (specs/touch-id-ssh-auth.md, "Orvlet's own commands"). */
export const SSH_TOUCH_ID_WINDOWS_NOTE =
  "Orvlet windows opened after you turn this on use it for the commands they start; windows already open keep their agent until you close and reopen them.";
export const SSH_TOUCH_ID_SWITCH_DESCRIPTION =
  "Point ssh at Orvlet's agent with the lines below. Turning this on or off applies to Orvlet windows opened afterwards. After turning it off, windows opened while it was on cannot sign with SSH until you reopen them.";
/** Shown, with the switch disabled, while the setting is off and Touch ID cannot prompt. */
export const SSH_TOUCH_ID_UNAVAILABLE = "Touch ID is not available on this Mac right now.";
/** Shown while the setting is on and Touch ID cannot prompt (no sensor, or locked after failed attempts). */
export const SSH_TOUCH_ID_UNAVAILABLE_WARNING =
  "Touch ID is not available on this Mac right now, so signatures with keys that need it fail. Unlock Touch ID with your Mac password (for example, lock the screen and log in again), then try again.";
export const SSH_TOUCH_ID_SCOPE_LABEL = "Only the keys I choose";
export const SSH_TOUCH_ID_SCOPE_DESCRIPTION =
  "Off: every key in your SSH agent needs Touch ID. On: only the keys you check below need it; the other keys sign through Orvlet's agent without Touch ID, as your own agent signs them for any program.";

export function SshTouchIdAgentSettingsGroup() {
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const enabled = settings?.sshTouchIdAgentEnabled === true;
  const selectedScope = settings?.sshTouchIdAgentKeyScope === "selected";
  const selectedKeys = settings?.sshTouchIdAgentKeys ?? [];
  const [status, setStatus] = useState<SshTouchIdAgentStatus | null>(null);
  const [keys, setKeys] = useState<SshAgentKeyList | null>(null);

  useEffect(() => {
    if (!platform?.getSshTouchIdAgentStatus) return;
    let active = true;
    platform.getSshTouchIdAgentStatus().then(
      (next) => {
        if (active) setStatus(next);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [platform, enabled]);

  useEffect(() => {
    if (!platform?.listSshTouchIdAgentKeys || !enabled || !selectedScope) return;
    let active = true;
    platform.listSshTouchIdAgentKeys().then(
      (next) => {
        if (active) setKeys(next);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [platform, enabled, selectedScope]);

  const save = useCallback(
    async (patch: { sshTouchIdAgentEnabled?: boolean; sshTouchIdAgentKeyScope?: "all" | "selected"; sshTouchIdAgentKeys?: string[] }) => {
      try {
        await update(patch);
      } catch (error) {
        logger.warn("[settings] saving Touch ID for SSH failed", { error: String(error) });
        toast("The Touch ID setting could not be saved.", { variant: "warning" });
      }
    },
    [update],
  );

  const toggleKey = useCallback(
    (fingerprint: string, needsTouchId: boolean) => {
      const next = needsTouchId
        ? [...new Set([...selectedKeys, fingerprint])].slice(0, SSH_TOUCH_ID_MAX_SELECTED_KEYS)
        : selectedKeys.filter((entry) => entry !== fingerprint);
      setKeys((current) =>
        current
          ? { ...current, keys: current.keys.map((key) => (key.fingerprint === fingerprint ? { ...key, requiresTouchId: needsTouchId } : key)) }
          : current,
      );
      void save({ sshTouchIdAgentKeys: next });
    },
    [save, selectedKeys],
  );

  if (!platform?.getSshTouchIdAgentStatus) return null;
  const home = status?.socketPath.match(/^\/Users\/[^/]+/u)?.[0];
  const available = status ? status.supported && status.touchIdAvailable : true;
  // Turning on needs Touch ID now; turning off is always possible.
  const switchDisabled = !enabled && status !== null && !available;
  return (
    <SettingsSubsection
      title="Touch ID for SSH keys"
      description="Orvlet stands in front of your SSH agent and asks for Touch ID before signatures it passes on. Only programs pointed at Orvlet's agent are protected (the lines below, and commands started in Orvlet windows opened while this is on); your original agent socket still signs without Touch ID for any program of your user that uses it. Orvlet never holds or reads your keys; manage them with ssh-add as usual."
    >
      <SwitchRow
        label="Ask for Touch ID before SSH signatures"
        description={switchDisabled ? SSH_TOUCH_ID_UNAVAILABLE : SSH_TOUCH_ID_SWITCH_DESCRIPTION}
        checked={enabled}
        disabled={switchDisabled}
        testId="settings-ssh-touch-id"
        onChange={(checked) => void save({ sshTouchIdAgentEnabled: checked })}
      />
      {enabled ? (
        <SwitchRow
          label={SSH_TOUCH_ID_SCOPE_LABEL}
          description={SSH_TOUCH_ID_SCOPE_DESCRIPTION}
          checked={selectedScope}
          testId="settings-ssh-touch-id-scope"
          onChange={(checked) => void save({ sshTouchIdAgentKeyScope: checked ? "selected" : "all" })}
        />
      ) : null}
      {enabled && selectedScope ? (
        <div className="flex flex-col gap-2 border-t border-border px-4 py-3" data-testid="settings-ssh-touch-id-keys">
          {keys?.error ? <p className="text-ui-sm text-foreground-subtle">{keys.error}</p> : null}
          {keys && !keys.error && keys.keys.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">Your SSH agent holds no keys. Add them with ssh-add.</p>
          ) : null}
          {keys?.keys.map((key) => (
            <label key={key.fingerprint} className="flex items-start gap-2 text-ui-sm text-foreground">
              <Checkbox
                checked={key.requiresTouchId}
                aria-label={`Needs Touch ID: ${key.comment || key.fingerprint}`}
                onCheckedChange={(checked) => toggleKey(key.fingerprint, checked === true)}
              />
              <span className="min-w-0">
                <span className="block">{key.comment || "Key without a comment"}</span>
                <span className="block break-all font-mono text-foreground-subtle">
                  {key.type} {key.fingerprint}
                </span>
              </span>
            </label>
          ))}
          {keys && keys.missing.length > 0 ? (
            <p className="text-ui-sm text-foreground-subtle">
              {keys.missing.length === 1 ? "One chosen key is" : `${keys.missing.length} chosen keys are`} not in your SSH
              agent now; they still need Touch ID when added back.
            </p>
          ) : null}
        </div>
      ) : null}
      {status && enabled ? (
        <div className="flex flex-col gap-1 border-t border-border px-4 py-3">
          {!available ? <p className="text-ui-sm text-foreground">{SSH_TOUCH_ID_UNAVAILABLE_WARNING}</p> : null}
          <p className="text-ui-sm text-foreground-subtle">
            {status.running ? "Add to ~/.ssh/config (Orvlet does not edit it):" : (status.error ?? "The agent is starting.")}
          </p>
          {status.running ? (
            <pre className="whitespace-pre-wrap break-all rounded-md bg-surface px-2 py-1 font-mono text-ui-sm text-foreground">
              {sshTouchIdAgentConfigLines(status.socketPath, home)}
            </pre>
          ) : null}
          {status.running ? (
            <p className="text-ui-sm text-foreground-subtle">
              For other tools and SSH commit signing (ssh-keygen -Y sign), export SSH_AUTH_SOCK={status.socketPath} in your
              shell. {SSH_TOUCH_ID_WINDOWS_NOTE}
            </p>
          ) : null}
        </div>
      ) : null}
      {/* Independent of the gate switch (specs/ssh-agent-secure-enclave-v153-row-1155.md). */}
      <SshSecureEnclaveKeysPanel />
    </SettingsSubsection>
  );
}
