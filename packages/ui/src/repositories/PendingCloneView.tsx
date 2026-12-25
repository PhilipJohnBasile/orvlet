// The page of a project that is still being cloned (row 3037, specs/repository-clone-and-discovery.md "Background
// clone"): progress with Cancel, the first prompt held until the checkout is ready, and a banner with Retry when
// the clone failed or was cancelled. The prompt is only sent after the clone finished and the project is open.
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Progress } from "@/components/ui/progress.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { retryBackgroundClone } from "@/repositories/backgroundClone.js";
import { formatClonePhase, overallCloneProgress } from "@/repositories/repositoryDialogs.js";
import { usePendingCloneStore } from "@/store/pendingCloneStore.js";

export function PendingCloneView() {
  const { gitService } = useBaseWorkspaceServices();
  const entry = usePendingCloneStore((state) => state.entries.find((candidate) => candidate.entryId === state.activeEntryId));
  const patch = usePendingCloneStore((state) => state.patch);
  const remove = usePendingCloneStore((state) => state.remove);
  const [draft, setDraft] = useState("");
  if (!entry) return <div className="p-6 text-foreground-subtle">This clone is no longer listed.</div>;
  const running = entry.state === "running";
  const ended = entry.state === "failed" || entry.state === "cancelled";
  const submit = () => {
    const text = (draft || entry.heldPrompt).trim();
    if (!text) return;
    patch(entry.entryId, { heldPrompt: text, delivery: "holding", deliveryError: null });
    setDraft("");
  };
  return (
    <section className="mx-auto flex h-full w-full max-w-2xl flex-col gap-4 p-6" data-testid="pending-clone-view" data-clone-state={entry.state} data-delivery={entry.delivery} aria-label={`Cloning ${entry.name}`}>
      <header>
        <h1 className="text-ui-lg font-medium text-foreground" data-testid="pending-clone-title">
          {entry.name}
        </h1>
        <p className="truncate text-ui-sm text-foreground-subtle" title={entry.destination}>
          {entry.url} → {entry.destination}
        </p>
      </header>
      {running ? (
        <div className="space-y-2" data-testid="pending-clone-progress">
          <Progress value={overallCloneProgress(entry.phase, entry.percent)} />
          <div className="flex items-center justify-between gap-2">
            <p className="text-ui-sm text-foreground-subtle">{formatClonePhase(entry.phase, entry.percent)}</p>
            <Button type="button" size="sm" variant="outline" data-testid="pending-clone-cancel" onClick={() => entry.cloneId && void gitService.cancelClone({ cloneId: entry.cloneId })}>
              Cancel clone
            </Button>
          </div>
          {entry.allowHttpsFallback ? <p className="text-ui-xs text-foreground-subtle">If the SSH key is refused, Orvlet tries HTTPS once and says so here.</p> : null}
        </div>
      ) : null}
      {entry.fellBackToHttps ? (
        <p role="status" className="text-ui-sm text-foreground" data-testid="pending-clone-https-notice">
          The SSH key was refused, so Orvlet cloned over HTTPS once instead.
        </p>
      ) : null}
      {ended ? (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-border bg-card p-3" data-testid="pending-clone-banner">
          <p className="min-w-0 break-words text-ui-sm text-destructive">{entry.state === "cancelled" ? "The clone was cancelled; the folder it created was removed." : `The clone failed: ${entry.error}`}</p>
          <div className="flex shrink-0 gap-2">
            <Button type="button" size="sm" data-testid="pending-clone-retry" onClick={() => void retryBackgroundClone(gitService, entry)}>
              Retry
            </Button>
            <Button type="button" size="sm" variant="ghost" data-testid="pending-clone-dismiss" onClick={() => remove(entry.entryId)}>
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}
      {entry.state === "succeeded" ? (
        <p role="status" className="text-ui-sm text-foreground" data-testid="pending-clone-done">
          {entry.delivery === "sent" ? "Cloned. Your first prompt was sent in a new task." : entry.delivery === "sending" ? "Cloned. Sending your first prompt…" : "Cloned and open as a project."}
        </p>
      ) : null}
      <div className="mt-auto space-y-2" data-testid="pending-clone-composer">
        {entry.heldPrompt && entry.delivery !== "idle" ? (
          <p className="rounded-md border border-border p-2 text-ui-sm" data-testid="pending-clone-held" data-delivery={entry.delivery}>
            <span className="block text-ui-xs text-foreground-subtle">
              {entry.delivery === "holding" ? (running ? "Held until the checkout is ready:" : ended ? "Held until the clone succeeds:" : "Sending soon:") : entry.delivery === "sent" ? "Sent:" : entry.delivery === "failed" ? `Not sent: ${entry.deliveryError}` : "Sending:"}
            </span>
            {entry.heldPrompt}
          </p>
        ) : null}
        {entry.delivery === "idle" || entry.delivery === "failed" ? (
          <>
            <textarea
              aria-label="First prompt"
              data-testid="pending-clone-prompt"
              className="min-h-24 w-full resize-none rounded-md border border-border bg-background p-2"
              placeholder="Write your first prompt while the repository downloads. It is sent when the checkout is ready."
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  submit();
                }
              }}
            />
            <div className="flex justify-end">
              <Button type="button" size="sm" disabled={!draft.trim()} data-testid="pending-clone-hold" onClick={submit}>
                Hold prompt
              </Button>
            </div>
          </>
        ) : null}
      </div>
    </section>
  );
}
