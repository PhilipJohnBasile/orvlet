import { useCallback, useEffect, useRef, useState } from "react";
import type { OrvletPluginContentReview } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";

export function PluginContentReviewDialog(props: {
  report: OrvletPluginContentReview;
  onDecision: (accepted: boolean) => void;
  title?: string;
  actionLabel?: string;
}) {
  const [acknowledged, setAcknowledged] = useState(false);
  return <Dialog open onOpenChange={(open) => { if (!open) props.onDecision(false); }}>
    <DialogContent className="max-w-2xl" data-testid="plugin-content-review-dialog">
      <DialogHeader><DialogTitle>{props.title ?? "Review install content"}</DialogTitle><DialogDescription>
        Local pattern scan of the retained files. Findings may be legitimate; no findings is not a security guarantee. Opaque files and Git metadata are hash-bound but their behavior is not inspected. This does not grant hook, tool or MCP permissions.
      </DialogDescription></DialogHeader>
      <div className="max-h-96 space-y-4 overflow-auto text-ui-base">
        {!props.report.complete && <p role="alert">Coverage is incomplete. Installation is blocked; resolve the listed issues and review again.</p>}
        {props.report.plugins.map((plugin) => <section key={plugin.id}>
          <h3 className="text-ui-base font-medium">{plugin.id}</h3>
          <p className="break-all text-ui-caption">Content digest: {plugin.digest}</p>
          {plugin.files.some((file) => file.inspection === "opaque") && <div role="status" className="my-2 text-ui-base">
            <p>Opaque files: {plugin.files.filter((file) => file.inspection === "opaque").length}. Bytes and permissions verified; behavior not inspected.</p>
            <ul>{plugin.files.filter((file) => file.inspection === "opaque").map((file) => <li key={file.path} className="break-all">{file.path} (mode {file.mode.toString(8)})</li>)}</ul>
          </div>}
          {plugin.findings.length === 0 && <p>No listed patterns found.</p>}
          <ul>{plugin.findings.map((finding, index) => <li key={index} className="my-2 break-all">
            {finding.path}:{finding.line} [{finding.rule}] {finding.explanation}
          </li>)}</ul>
          {plugin.issues.map((issue, index) => <p key={index} className="break-all">{issue.path}: {issue.reason}</p>)}
          <details><summary>Reviewed file hashes ({plugin.files.length})</summary>
            {plugin.files.map((file) => <p key={file.path} className="break-all text-ui-caption">{file.path} — {file.bytes} bytes — mode {file.mode.toString(8)} — {file.inspection} — {file.sha256}</p>)}
          </details>
        </section>)}
      </div>
      <label className="flex items-center gap-2 text-ui-base"><Checkbox checked={acknowledged} onCheckedChange={(value) => setAcknowledged(value === true)} />I reviewed the findings and any opaque files, and understand the scan limits.</label>
      <DialogFooter><Button variant="outline" onClick={() => props.onDecision(false)}>Cancel</Button>
        <Button
          data-testid="plugin-content-review-accept"
          disabled={!acknowledged || !props.report.complete || props.report.expiresAt <= Date.now()}
          onClick={() => props.onDecision(true)}
        >
          {props.actionLabel ?? "Continue with reviewed content"}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

/** One ephemeral decision per mounted settings surface; unmount/target changes cancel it. */
export function usePluginContentReview(targetKey: string, labels?: { title?: string; actionLabel?: string }) {
  const [report, setReport] = useState<OrvletPluginContentReview | null>(null);
  const pending = useRef<((accepted: boolean) => void) | null>(null);
  const mounted = useRef(false);
  const activeTarget = useRef(targetKey);
  activeTarget.current = targetKey;
  const decide = useCallback((accepted: boolean) => { const resolve = pending.current; pending.current = null; setReport(null); resolve?.(accepted); }, []);
  useEffect(() => { mounted.current = true; decide(false); return () => { mounted.current = false; pending.current?.(false); pending.current = null; }; }, [targetKey, decide]);
  const review = useCallback((next: OrvletPluginContentReview): Promise<boolean> => {
    if (!mounted.current || activeTarget.current !== targetKey) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      pending.current?.(false); pending.current = resolve; setReport(next);
    });
  }, [targetKey]);
  return {
    review,
    cancel: () => decide(false),
    dialog: report ? (
      <PluginContentReviewDialog
        key={report.reviewId}
        report={report}
        onDecision={decide}
        title={labels?.title}
        actionLabel={labels?.actionLabel}
      />
    ) : null,
  };
}
