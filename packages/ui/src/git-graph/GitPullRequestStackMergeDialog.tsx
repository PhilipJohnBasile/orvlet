// Merge a GitHub pull request stack (row 3049, specs/github-pull-request-stacks.md): the one
// confirmation lists the layers that merge (bottom first), the layers that are only rebased, and the
// method; the result reports every layer, so a partial failure is visible per layer.
import type { GitHubPullRequestStackMergeResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export type StackMergeMethod = "merge" | "squash" | "rebase";
export type StackMergeLayerView = { number: number; title: string; headRefName: string; baseRefName: string };

export function GitPullRequestStackMergeDialog({
  open,
  merge,
  rebase,
  method,
  methods,
  busy,
  error,
  result,
  onMethodChange,
  onClose,
  onConfirm,
}: {
  open: boolean;
  merge: readonly StackMergeLayerView[];
  rebase: readonly StackMergeLayerView[];
  method: StackMergeMethod;
  methods: readonly StackMergeMethod[];
  busy: boolean;
  error: string;
  result: GitHubPullRequestStackMergeResult | null;
  onMethodChange: (method: StackMergeMethod) => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const target = merge[0]?.baseRefName ?? "the base branch";
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy && !next) onClose();
      }}
    >
      <DialogContent className="max-h-[85vh] gap-4 overflow-y-auto sm:max-w-xl" data-testid="pull-request-stack-merge-dialog">
        <DialogHeader>
          <DialogTitle>Merge stack</DialogTitle>
          <DialogDescription>
            GitHub merges these layers one at a time, lowest first, into {target}. Branch rules, required
            checks and merge queues still decide each one. Layers above are moved onto {target} and
            rebased on GitHub; your local checkout is not changed.
          </DialogDescription>
        </DialogHeader>
        {result === null ? (
          <>
            <ul className="flex flex-col gap-1" aria-label="Layers to merge">
              {merge.map((layer) => (
                <li key={layer.number} data-stack-merge-layer={layer.number} className="rounded-md border border-border p-2 text-ui-sm">
                  <span className="font-mono">#{layer.number}</span> {layer.title}
                  <span className="block truncate text-ui-caption text-foreground-subtle">Merge · {layer.headRefName}</span>
                </li>
              ))}
              {rebase.map((layer) => (
                <li key={layer.number} data-stack-rebase-layer={layer.number} className="rounded-md border border-border p-2 text-ui-sm">
                  <span className="font-mono">#{layer.number}</span> {layer.title}
                  <span className="block truncate text-ui-caption text-foreground-subtle">Rebase only · {layer.headRefName}</span>
                </li>
              ))}
            </ul>
            <label className="flex items-center gap-2 text-ui-base">
              Merge method
              <Select value={method} disabled={busy} onValueChange={(nextValue) => onMethodChange(nextValue as StackMergeMethod)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Stack merge method">
<SelectValue />
</SelectTrigger>
<SelectContent>
                {methods.map((entry) => (
                  <SelectItem value={entry} key={entry}>
                    {entry}
                  </SelectItem>
                ))}
              </SelectContent>
</Select>
            </label>
          </>
        ) : (
          <section aria-label="Stack merge result" data-testid="pull-request-stack-merge-result" data-complete={String(result.complete)}>
            <p role="status" className="text-ui-sm">
              {result.complete ? "Every layer finished." : "The stack stopped before every layer finished."}
            </p>
            <ul className="mt-2 flex flex-col gap-1">
              {result.layers.map((layer) => (
                <li
                  key={`${layer.role}-${layer.number}`}
                  data-stack-merge-outcome={layer.number}
                  data-stack-merge-action={layer.action}
                  className="rounded-md border border-border p-2 text-ui-sm"
                >
                  <span className="font-mono">#{layer.number}</span> {layer.action}
                  <span className="block text-ui-caption text-foreground-subtle">{layer.message}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {error ? (
          <p role="alert" className="break-words text-danger">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>
            {result === null ? "Cancel" : "Close"}
          </Button>
          {result === null ? (
            <Button type="button" size="sm" disabled={busy || merge.length === 0} onClick={onConfirm} data-testid="pull-request-stack-merge-confirm">
              {busy ? "Merging…" : `Merge ${merge.length} layer${merge.length === 1 ? "" : "s"}`}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
