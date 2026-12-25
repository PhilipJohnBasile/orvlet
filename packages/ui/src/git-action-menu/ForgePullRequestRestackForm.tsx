// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// GitCafe server-side stack restack form with non-destructive dry-run preview and confirmed execute (specs/source-control-forges.md).
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

export function ForgePullRequestRestackForm({
  workspacePath,
  workspaceIdentity,
  defaultStack,
  pending,
  onExecuted,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  defaultStack: string;
  pending: boolean;
  onExecuted: (message: string) => void;
}) {
  const { gitService } = useServices();
  const confirm = useConfirmDialog();
  const [stack, setStack] = useState(defaultStack);
  const [busy, setBusy] = useState<"dry-run" | "execute" | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setStack(defaultStack);
    setPreview(null);
    setError(null);
  }, [defaultStack]);

  const base = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
  const trimmed = stack.trim();

  const previewRestack = async () => {
    if (!trimmed) return;
    if (typeof gitService.forgeRestackStack !== "function") {
      setError("Stack restack is unavailable in this host.");
      return;
    }
    setBusy("dry-run");
    setError(null);
    try {
      const result = await gitService.forgeRestackStack({ ...base, stack: trimmed, dryRun: true });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setPreview(result.value.message);
    } catch (caught) {
      setError(getErrorMessage(caught));
    } finally {
      setBusy(null);
    }
  };

  const executeRestack = async () => {
    if (!trimmed) return;
    const confirmed = await confirm({
      testId: "forge-pr-restack-confirm",
      title: `Restack stack ${trimmed}?`,
      description: `Restacks stack ${trimmed} on GitCafe's server.`,
      confirmLabel: "Restack stack",
    });
    if (!confirmed) return;
    if (typeof gitService.forgeRestackStack !== "function") {
      setError("Stack restack is unavailable in this host.");
      return;
    }
    setBusy("execute");
    setError(null);
    try {
      const result = await gitService.forgeRestackStack({ ...base, stack: trimmed, dryRun: false });
      if (!result.ok) {
        setError(result.error.message);
        toast(result.error.message, { variant: "warning" });
        return;
      }
      setPreview(null);
      onExecuted(result.value.message || `Restacked stack ${trimmed}.`);
    } catch (caught) {
      const message = getErrorMessage(caught);
      setError(message);
      toast(message, { variant: "warning" });
    } finally {
      setBusy(null);
    }
  };

  const disabled = pending || busy !== null;

  return (
    <form
      className="flex flex-col gap-1.5"
      data-testid="forge-pr-restack-form"
      onSubmit={(event) => {
        event.preventDefault();
        void executeRestack();
      }}
    >
      <div className="flex items-center gap-2">
        <Input
          aria-label="Stack"
          placeholder="Stack id or number"
          value={stack}
          disabled={disabled}
          data-testid="forge-pr-restack-stack"
          onChange={(event) => {
            setStack(event.target.value);
            setPreview(null);
            setError(null);
          }}
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || !trimmed}
          data-testid="forge-pr-restack-dry-run"
          onClick={() => void previewRestack()}
        >
          {busy === "dry-run" ? "Previewing…" : "Preview restack"}
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={disabled || !trimmed}
          data-testid="forge-pr-restack-execute"
        >
          {busy === "execute" ? "Restacking…" : "Restack stack"}
        </Button>
      </div>
      {preview ? (
        <p className="rounded-md border border-border bg-surface px-2 py-1 text-ui-sm text-foreground" data-testid="forge-pr-restack-preview">
          {preview}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="forge-pr-restack-error">
          {error}
        </p>
      ) : null}
    </form>
  );
}
