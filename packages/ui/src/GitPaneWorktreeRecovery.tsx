import { Button } from "@/components/ui/button.js";
import type { useWorktreeParking } from "@/git-action-menu/useWorktreeParking.js";

export function GitPaneWorktreeRecovery({ parking }: { parking: ReturnType<typeof useWorktreeParking> }) {
  return (
    <section className="flex flex-col gap-2 rounded-md border border-border p-2" aria-label="Worktree recovery copies" data-testid="git-worktree-recovery">
      <div className="flex items-center gap-2">
        <span className="flex-1 text-ui-base font-medium">Recovery copies</span>
        <Button type="button" size="sm" variant="ghost" disabled={parking.loading || parking.busy !== null} onClick={() => void parking.refresh()}>Refresh copies</Button>
      </div>
      <p className="text-ui-sm text-foreground-subtle">Recovery copies do not reclaim disk space and retain original checkouts. Explicit Park reclaims checkout files only after verification; its branch, task and recovery remain.</p>
      {!parking.canMutate ? <p className="text-ui-sm text-foreground-subtle">Saving and recovering copies is available for local projects.</p> : null}
      {parking.loading ? <p className="text-ui-sm text-foreground-subtle">Loading recovery copies…</p> : null}
      {parking.busy ? <p role="status" className="text-ui-sm text-foreground-subtle">{parking.busy.startsWith("capture:") ? "Saving recovery copy…" : parking.busy.startsWith("verify:") ? "Verifying recovery…" : "Recovering copy…"}</p> : null}
      {parking.error ? <p role="alert" className="whitespace-pre-wrap break-words text-ui-base text-destructive">{parking.error}</p> : null}
      {parking.message ? <p role="status" className="break-words text-ui-base text-foreground">{parking.message}</p> : null}
      {parking.data?.captures.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No saved recovery copies.</p> : null}
      <ul className="flex flex-col gap-2">
        {parking.data?.captures.map((capture) => (
          <li key={capture.recoveryId} className="flex items-start gap-2" data-testid="git-worktree-recovery-copy">
            <div className="min-w-0 flex-1 text-ui-base">
              <p>{capture.branch} · {capture.state}</p>
              <p className="break-words font-mono text-ui-sm text-foreground-subtle">{capture.state === "parked" ? "Parked checkout" : "Original checkout"}: {capture.sourceWorktreePath}</p>
              <p className="text-ui-sm text-foreground-subtle">Saved {capture.createdAt}</p>
              {capture.recoveredWorktreePath ? <p className="break-words font-mono text-ui-sm text-foreground-subtle">{capture.state === "incomplete" ? "Incomplete checkout retained" : "Recovered checkout"}: {capture.recoveredWorktreePath}</p> : null}
              {capture.state === "interrupted" ? <p className="text-ui-sm text-warning">Park was interrupted. Restore keeps the checkout if it still matches the capture, or recreates it if it was removed.</p> : null}
              {capture.state === "incomplete" ? <p className="text-ui-sm text-warning">Verify preserved data to finish a fully restored copy. Partial or changed contents are retained and cannot be overwritten.</p> : null}
            </div>
            <Button type="button" size="sm" variant="ghost" disabled={!parking.canMutate || parking.busy !== null} onClick={() => void (["parked", "interrupted", "restoring", "restored"].includes(capture.state) ? parking.restore(capture) : parking.recover(capture))}>{["parked", "interrupted", "restoring", "restored"].includes(capture.state) ? "Restore original checkout…" : capture.state === "incomplete" ? "Verify recovery…" : "Recover copy…"}</Button>
          </li>
        ))}
      </ul>
      {parking.data?.issues.map((issue) => <p key={issue.recoveryId} role="alert" className="break-words text-ui-sm text-warning">{issue.recoveryId}: {issue.message}</p>)}
    </section>
  );
}
