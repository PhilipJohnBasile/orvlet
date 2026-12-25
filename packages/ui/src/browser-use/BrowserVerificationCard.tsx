import { useEffect, useRef, useState } from "react";
import type { BrowserVerificationReceipt } from "@orvlet/shared";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { Button } from "@/components/ui/button.js";
import { Badge } from "@/components/ui/badge.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { browserVerificationOwnerMatches } from "./browserVerificationEvidence.js";

/** Recorded check data is immutable; Reveal requests only the exact existing native resource. */
export function BrowserVerificationCard({ verification, actionVerification = verification }: {
  verification: BrowserVerificationReceipt;
  actionVerification?: BrowserVerificationReceipt | null;
}) {
  const opener = useArtifactOpener();
  const platform = useOptionalPlatform();
  // The owner context is also used by product cards. Older hosts have no taskId and cannot reveal.
  const taskId = opener && "taskId" in opener && typeof opener.taskId === "string" ? opener.taskId : undefined;
  const owner = opener ? { workspacePath: opener.workspacePath, workspaceIdentity: opener.workspaceIdentity,
    remoteSessionId: opener.remoteSessionId, taskId } : null;
  const matches = Boolean(actionVerification && actionVerification.verificationId === verification.verificationId &&
    browserVerificationOwnerMatches(actionVerification, owner));
  const recordedDate = new Date(verification.checkedAt);
  const recordedAt = Number.isNaN(recordedDate.getTime()) ? "Unknown time" : recordedDate.toISOString();
  const scopeKey = JSON.stringify([owner?.workspaceIdentity?.trim() || owner?.workspacePath,
    owner?.remoteSessionId, taskId, actionVerification?.verificationId ?? verification.verificationId]);
  const currentScope = useRef(scopeKey);
  currentScope.current = scopeKey;
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  useEffect(() => { setFeedback(null); }, [scopeKey]);
  const canReveal = matches && Boolean(actionVerification?.revealToken && platform?.browserViewRevealVerification);
  const reveal = async () => {
    if (!canReveal || pending.current || !owner || !taskId || !actionVerification || !platform?.browserViewRevealVerification) return;
    pending.current = true;
    setBusy(true);
    setFeedback(null);
    const admittedScope = scopeKey;
    try {
      const result = await platform.browserViewRevealVerification({ verification: actionVerification,
        workspaceKey: owner.workspaceIdentity?.trim() || owner.workspacePath!,
        ...(owner.remoteSessionId ? { remoteSessionId: owner.remoteSessionId } : {}),
        sessionId: taskId, turnId: actionVerification.turnId });
      if (currentScope.current === admittedScope) {
        setFeedback(result.revealed ? "Checked tab revealed." : `Cannot reveal this check: ${result.reason ?? "the browser state changed"}.`);
      }
    } catch (error) {
      if (currentScope.current === admittedScope) setFeedback(error instanceof Error ? error.message : "Cannot reveal this check.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return <section aria-label="Recorded browser check" className="flex flex-col gap-2 rounded-md border border-border bg-card p-3 text-ui-sm">
    <div className="flex items-start justify-between gap-2">
      <h3 className="text-ui-base font-medium">{verification.label}</h3>
      <Badge variant={verification.outcome === "passed" ? "secondary" : "outline"}>{verification.outcome}</Badge>
    </div>
    <p className="break-all">Checked page: {verification.checkedUrl || "No page was checked"}</p>
    <p className="text-foreground-subtle">Run: {verification.turnId} · Browser generation: {verification.browserGeneration}<br />
      Recorded: {recordedAt}</p>
    {verification.message ? <p className="whitespace-pre-wrap break-words">{verification.message}</p> : null}
    <Button type="button" variant="outline" size="sm" disabled={!canReveal || busy} onClick={() => void reveal()}>Reveal checked tab</Button>
    {!matches ? <p className="text-foreground-subtle">Reveal is available only in the recorded task and workspace.</p> :
      !actionVerification?.revealToken ? <p className="text-foreground-subtle">This check has no current tab to reveal.</p> : null}
    {feedback ? <p role="status">{feedback}</p> : null}
  </section>;
}
