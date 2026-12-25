// Settings → Git: the active project's pre-commit security hook (specs/security-gate.md, "Pre-commit
// hook", desktop). The Host runs the bundled `orvlet security hook` command, which owns the hook file;
// this card shows the hook folder, its state and the exact script before Install, and changes
// nothing until the user clicks Install, Replace or Remove.
import { useCallback, useEffect, useState } from "react";
import type { SecurityHookStatus } from "@orvlet/shared/security-hook";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

const STATE_TEXT: Record<SecurityHookStatus["state"], string> = {
  "not-installed": "Not installed.",
  orvlet: "Orvlet's hook is installed: commits stop when the staged changes have a high-severity finding.",
  foreign: "Another tool's pre-commit hook is installed. Replace keeps it as a backup that Remove restores.",
};

export function SecurityHookCard({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string;
}) {
  const { systemService } = useServices();
  const [status, setStatus] = useState<SecurityHookStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const available = Boolean(
    systemService.getSecurityHookStatus && systemService.installSecurityHook && systemService.removeSecurityHook,
  );
  // This Host's own projects only: a remote project's hook lives on its own host, so a path that
  // merely matches is never acted on here (its workspace identity differs from the path).
  const remote = Boolean(workspaceIdentity?.trim() && workspaceIdentity.trim() !== workspacePath);
  const target = workspacePath && !remote
    ? { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }
    : null;
  const targetKey = target ? `${target.workspaceIdentity ?? ""}\u0000${target.workspacePath}` : "";

  const reload = useCallback(async () => {
    if (!available || !target) return;
    try {
      setStatus(await systemService.getSecurityHookStatus!(target));
      setLoadError(null);
    } catch (error) {
      setStatus(null);
      setLoadError(getErrorMessage(error));
    }
    // targetKey stands for target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [available, systemService, targetKey]);
  useEffect(() => {
    setMessage(null);
    void reload();
  }, [reload]);

  if (!available || !target) return null;

  const change = async (work: () => Promise<{ status: SecurityHookStatus; message: string }>) => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await work();
      setStatus(result.status);
      setMessage({ tone: "ok", text: result.message });
    } catch (error) {
      setMessage({ tone: "error", text: getErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSubsection
      title="Security check before commits"
      description="A Git pre-commit hook in this project that runs Orvlet's local security scan on the staged changes. It runs on this Mac only, holds no credentials, and git commit --no-verify skips it once."
    >
      <SettingsGroupCard>
        <div className="space-y-3 px-4 py-3 text-ui-sm" data-testid="security-hook-card">
          {loadError ? (
            <p role="alert" className="text-destructive" data-testid="security-hook-error">
              {loadError}
            </p>
          ) : null}
          {status ? (
            <>
              <p className="break-all font-mono text-ui-xs text-foreground-subtle" data-testid="security-hook-path">
                {status.hookPath}
              </p>
              <p className="text-foreground" data-testid="security-hook-state" data-state={status.state}>
                {STATE_TEXT[status.state]}
              </p>
              {status.state !== "orvlet" ? (
                <details className="text-ui-xs text-foreground-subtle">
                  <summary>The script Install writes</summary>
                  <pre
                    className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-surface p-2 font-mono"
                    data-testid="security-hook-script"
                  >
                    {status.script}
                  </pre>
                </details>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {status.state === "not-installed" ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy}
                    data-testid="security-hook-install"
                    onClick={() => void change(() => systemService.installSecurityHook!(target))}
                  >
                    Install hook
                  </Button>
                ) : null}
                {status.state === "foreign" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    data-testid="security-hook-replace"
                    onClick={() => void change(() => systemService.installSecurityHook!({ ...target, replaceForeign: true }))}
                  >
                    Replace with Orvlet's hook
                  </Button>
                ) : null}
                {status.state === "orvlet" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    data-testid="security-hook-remove"
                    onClick={() => void change(() => systemService.removeSecurityHook!(target))}
                  >
                    Remove hook
                  </Button>
                ) : null}
              </div>
            </>
          ) : null}
          {message ? (
            <p
              role={message.tone === "error" ? "alert" : "status"}
              className={message.tone === "error" ? "text-destructive" : "text-foreground-subtle"}
              data-testid="security-hook-message"
            >
              {message.text}
            </p>
          ) : null}
        </div>
      </SettingsGroupCard>
    </SettingsSubsection>
  );
}
