// Settings → Connectors → Linear (specs/linear-issue-tasks.md "Key custody"): the user's own Linear
// API key, kept in the Local Host's encrypted credential store. The field is cleared after saving and
// the key never comes back to this page.
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

export function LinearSettings() {
  const service = useOptionalBaseWorkspaceServices()?.linearService ?? null;
  const [accountName, setAccountName] = useState("");
  const account = accountName.trim().toLowerCase() || undefined;
  const [status, setStatus] = useState<{ account: string | undefined; saved: boolean }>();
  const saved = status && status.account === account ? status.saved : null;
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      setStatus({ account, saved: (await service.getKeyStatus(account)).saved });
    } catch (error) {
      logger.warn("[linear] key status failed", error instanceof Error ? error.name : "error");
    }
  }, [service, account]);
  useEffect(() => { void refresh(); }, [refresh]);

  if (!service) return null;

  const run = async (operation: () => Promise<void>, failure: string) => {
    setBusy(true);
    try {
      await operation();
    } catch (error) {
      // The message comes from validation or the Host and never contains the key.
      toast(`${failure}: ${errorText(error)}`, { variant: "warning" });
    } finally {
      setBusy(false);
      await refresh();
    }
  };

  return (
    <SettingsSubsection
      title="Linear"
      description="Start tasks from Linear issues and post a status comment you confirm. Uses your own Linear personal API key (Settings → Security & access → Personal API keys in Linear). The key is kept in the credential store on this Mac and is sent only to Linear. Refused while Work offline is on."
    >
      <div data-testid="settings-linear">
        <SettingsRow
          label="Account name"
          description="Leave blank for the default account."
          control={<Input
            aria-label="Linear account name"
            autoComplete="off"
            disabled={busy}
            maxLength={63}
            value={accountName}
            onChange={(event) => {
              setAccountName(event.currentTarget.value);
              setKey("");
              setCheck(null);
            }}
          />}
        />
        <SettingsRow
          label="Personal API key"
          description={saved ? "Saved in the credential store. Enter a new key to replace it." : "Not saved."}
          controlLayout="wide"
          control={
            <div className="flex gap-2">
              <Input
                type="password"
                autoComplete="off"
                value={key}
                placeholder={saved ? "Saved" : "lin_api_…"}
                aria-label="Linear API key"
                data-testid="settings-linear-key"
                onChange={(event) => setKey(event.currentTarget.value)}
              />
              <Button
                type="button"
                disabled={busy || !key.trim()}
                data-testid="settings-linear-save"
                onClick={() => void run(async () => {
                  await service.saveKey({ apiKey: key.trim(), ...(account ? { account } : {}) });
                  setKey("");
                  setCheck(null);
                  toast("Linear API key saved.");
                }, "Could not save the key")}
              >
                Save
              </Button>
            </div>
          }
        />
        <SettingsRow
          label={
            <span className="flex items-center gap-2">
              <StatusDot tone={check ? (check.ok ? "green" : "amber") : "muted"} />
              <span data-testid="settings-linear-status">{check?.text ?? (saved === null ? "Checking…" : saved ? "Key saved, not checked" : "No key")}</span>
            </span>
          }
          control={
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={busy || !saved}
                data-testid="settings-linear-check"
                onClick={() => void run(async () => {
                  try {
                    const viewer = await service.checkKey(account);
                    setCheck({ ok: true, text: `Connected as ${viewer.name}` });
                  } catch (error) {
                    setCheck({ ok: false, text: errorText(error) });
                  }
                }, "Could not check the key")}
              >
                Check
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy || !saved}
                data-testid="settings-linear-remove"
                onClick={() => void run(async () => {
                  await service.removeKey(account);
                  setCheck(null);
                  toast("Linear API key removed.");
                }, "Could not remove the key")}
              >
                Remove
              </Button>
            </div>
          }
        />
      </div>
    </SettingsSubsection>
  );
}
