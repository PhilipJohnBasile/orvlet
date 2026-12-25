// Settings → About → Command line (specs/project-theme-cli.md): installs or removes the `orvlet` launcher in a
// folder on the PATH. Orvlet lists only folders it can write, asks in a native sheet before each change, never
// replaces a file it did not write and removes only its own launcher. Desktop only; renders nothing elsewhere.
import { useCallback, useEffect, useState } from "react";
import type { CliLinkState } from "@orvlet/shared/cli-link";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

export const TID_COMMAND_LINE = "settings-command-line";

const STATE_TEXT = {
  none: "No orvlet command here yet.",
  ours: "Installed by Orvlet.",
  other: "A different file named orvlet is here. Orvlet will not replace it.",
} as const;

export function CommandLineSection() {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<CliLinkState | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!platform?.getCliLinkState) return undefined;
    let disposed = false;
    platform
      .getCliLinkState()
      .then((next) => {
        if (!disposed) setState(next);
      })
      .catch((error: unknown) => logger.warn("[cli-link] reading failed", error));
    return () => {
      disposed = true;
    };
  }, [platform]);

  const change = useCallback(
    async (action: "install" | "remove", folder: string) => {
      const run = action === "install" ? platform?.installCliLink : platform?.removeCliLink;
      if (!run) return;
      setBusy(true);
      try {
        const result = await run({ folder });
        setState(result.state);
        setMessage(result.message);
      } catch (error) {
        logger.warn("[cli-link] change failed", error);
        setMessage("Orvlet could not change the command line link.");
      } finally {
        setBusy(false);
      }
    },
    [platform],
  );

  if (!platform?.getCliLinkState || !state) return null;
  return (
    <div data-testid={TID_COMMAND_LINE} className="min-w-0 space-y-3">
      <div className="space-y-1">
        <h3 className="text-ui-lg font-semibold text-foreground">Command line</h3>
        <p className="text-ui-base leading-6 text-foreground-subtle">
          Put the orvlet command on your PATH so you can run orvlet project, orvlet theme and orvlet open from a terminal.
          Orvlet only writes one small launcher file, in a folder you choose, after you confirm. It never replaces a file
          it did not write.
        </p>
      </div>
      {!state.available ? (
        <p className="text-ui-base text-foreground-subtle" role="status">
          {state.unavailableReason ?? "The Orvlet command is not available in this installation."}
        </p>
      ) : state.folders.length === 0 ? (
        <p className="text-ui-base text-foreground-subtle" role="status">
          No folder on your PATH is writable by Orvlet. Create ~/.local/bin and add it to your PATH, then reopen this page.
        </p>
      ) : (
        <SettingsGroupCard>
          {state.folders.map((entry) => (
            <SettingsRow
              key={entry.folder}
              label={<span className="font-mono break-all">{entry.folder}</span>}
              description={`${STATE_TEXT[entry.state]}${entry.onPath ? "" : " Not on the PATH of this app; add it to your shell PATH."}`}
              control={
                entry.state === "ours" ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    data-testid={`settings-command-line-remove-${entry.folder}`}
                    onClick={() => void change("remove", entry.folder)}
                  >
                    Remove
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || entry.state === "other"}
                    data-testid={`settings-command-line-install-${entry.folder}`}
                    onClick={() => void change("install", entry.folder)}
                  >
                    Install
                  </Button>
                )
              }
            />
          ))}
        </SettingsGroupCard>
      )}
      {message ? (
        <p className="text-ui-base text-foreground-subtle" role="status" data-testid="settings-command-line-message">
          {message}
        </p>
      ) : null}
    </div>
  );
}
