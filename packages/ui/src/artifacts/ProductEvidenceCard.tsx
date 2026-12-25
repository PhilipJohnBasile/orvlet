import { useEffect, useRef, useState } from "react";
import { buildRemoteWorkspaceIdentity } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { useArtifactOpener } from "./ArtifactOpenerContext.js";
import { productEvidencePrompt, readProductEvidence, selectProductEvidence, type CapturedProductEvidence } from "./productEvidence.js";

interface Props { raw: unknown; toolCallId: string; workspacePath: string; finished: boolean }

export function ProductEvidenceCard(props: Props) {
  if (!props.finished) return null;
  const result = readProductEvidence(props.raw, props.toolCallId);
  if (result.kind === "absent") return null;
  if (result.kind === "unsupported") return <p role="status" className="text-ui-sm text-foreground-subtle">This captured result has an unsupported or oversized evidence schema. Review the original tool result.</p>;
  return <SupportedProductEvidenceCard {...props} capture={result.capture} />;
}

function SupportedProductEvidenceCard(props: Props & { capture: CapturedProductEvidence }) {
  const opener = useArtifactOpener();
  const resolution = useWorkspaceServicesResolution(props.workspacePath, opener?.remoteSessionId, opener?.workspaceIdentity);
  const remoteSession = useRemoteWorkspaceSessionStore((state) =>
    opener?.remoteSessionId ? state.sessionsById[opener.remoteSessionId] : undefined);
  const baseOwner = useRemoteWorkspaceSessionStore((state) => state.baseServices);
  const [selected, setSelected] = useState<number[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<{ fingerprint: string; indices: number[]; prompt: string;
    owner: unknown; remoteOwner: unknown; baseOwner: unknown } | null>(null);
  const [accepted, setAccepted] = useState(false);
  const admitted = useRef(false);
  const latest = useRef({ props, opener, resolution, remoteSession });
  latest.current = { props, opener, resolution, remoteSession };
  const d = props.capture.data;
  const fingerprint = JSON.stringify([props.workspacePath, opener?.workspaceIdentity?.trim() || props.workspacePath,
    opener?.remoteSessionId ?? null, opener?.taskId ?? null, props.capture]);
  useEffect(() => { setSelected([]); }, [fingerprint, resolution.services]);
  const routeReady = Boolean(opener?.available && opener.taskId && opener.workspacePath === props.workspacePath
    && resolution.rpcReady && (!resolution.isRemoteTarget || (opener.workspaceIdentity?.trim() && opener.remoteSessionId
      && resolution.remoteSessionId === opener.remoteSessionId && remoteSession?.target
      && buildRemoteWorkspaceIdentity(props.workspacePath, remoteSession.target) === opener.workspaceIdentity.trim())));
  const stale = Boolean(review && (review.fingerprint !== fingerprint || review.owner !== resolution.services
    || review.remoteOwner !== remoteSession?.services || (!resolution.isRemoteTarget && review.baseOwner !== baseOwner)));
  function beginReview() {
    try {
      if (!routeReady) throw new Error("The owning workspace is unavailable. Reconnect it before reviewing a task.");
      setReview({ fingerprint, indices: [...selected], prompt: productEvidencePrompt(props.capture, selected),
        owner: resolution.services, remoteOwner: remoteSession?.services, baseOwner });
      setError(null);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Could not review this captured evidence."); }
  }
  function openDraft() {
    if (admitted.current || !review) return;
    const current = latest.current;
    const result = readProductEvidence(current.props.raw, current.props.toolCallId);
    const owner = current.opener;
    const currentFingerprint = result.kind === "supported" ? JSON.stringify([current.props.workspacePath,
      owner?.workspaceIdentity?.trim() || current.props.workspacePath, owner?.remoteSessionId ?? null,
      owner?.taskId ?? null, result.capture]) : null;
    const liveRemote = owner?.remoteSessionId ? useRemoteWorkspaceSessionStore.getState().sessionsById[owner.remoteSessionId] : undefined;
    if (!routeReady || stale || currentFingerprint !== review.fingerprint || current.resolution.services !== review.owner
      || (current.resolution.isRemoteTarget && (!liveRemote || liveRemote.services !== review.remoteOwner))
      || (!current.resolution.isRemoteTarget && useRemoteWorkspaceSessionStore.getState().baseServices !== review.baseOwner)) {
      setError("The result or owning workspace changed. Review the captured evidence again."); return;
    }
    try {
      selectProductEvidence(result.kind === "supported" ? result.capture : props.capture, review.indices);
      const tookRequest = requestStartSuggestedTask({ workspacePath: current.props.workspacePath,
        ...(owner?.workspaceIdentity?.trim() ? { workspaceIdentity: owner.workspaceIdentity.trim() } : {}),
        ...(owner?.remoteSessionId ? { remoteSessionId: owner.remoteSessionId } : {}), prompt: review.prompt, submit: false });
      if (!tookRequest) { setError("The investigation draft was not accepted. Retry opening it explicitly."); return; }
      admitted.current = true; setAccepted(true); setReview(null); setError(null);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Could not open the investigation draft."); }
  }
  return <section aria-label="Captured product evidence" className="rounded border bg-card p-3 text-ui-sm flex flex-col gap-2">
    <h3 className="text-ui-base">{d.title}</h3>
    <p className="break-all">{d.domain} · {d.status}<br />MCP server: {props.capture.serverName}<br />Tool: {props.capture.toolName}<br />Tool call: {props.capture.toolCallId}<br />
      Reported tenant: {d.source.tenant}<br />Reported project: {d.source.project}<br />Stable identity: {d.source.stableId}<br />
      Captured query time: {d.source.queriedAt}<br />Captured revision: {d.source.revision}</p>
    <p className="text-foreground-subtle">Untrusted captured data; live data may have changed. Displaying this card does not read or write a connector.</p>
    {d.evidence.map((item, index) => <label key={item.id} className="flex gap-2 items-start">
      <input type="checkbox" aria-label={`Select ${item.label}`} checked={selected.includes(index)} disabled={accepted || Boolean(review)}
        onChange={(event) => setSelected(event.target.checked ? [...selected, index].sort((a, b) => a - b) : selected.filter((value) => value !== index))} />
      <span className="whitespace-pre-wrap break-all">{item.label}{"\n"}{item.text}</span>
    </label>)}
    <Button size="sm" variant="ghost" disabled={!routeReady || accepted || selected.length === 0} onClick={beginReview}>Review investigation</Button>
    {!routeReady ? <p role="status">Reconnect the owning workspace to open an investigation draft.</p> : null}
    {accepted ? <p role="status">Investigation draft opening requested. Review and send it in the composer.</p> : null}
    {error ? <p role="alert" className="text-destructive">{error}</p> : null}
    {review ? <Dialog open onOpenChange={(open) => { if (!open) setReview(null); }}>
      <DialogContent><DialogHeader><DialogTitle>Review captured evidence</DialogTitle>
        <DialogDescription>This opens an investigation draft in the owning workspace. Sending it remains your action; normal tool permissions and approvals apply.</DialogDescription></DialogHeader>
        <p className="break-all text-ui-sm">Workspace: {props.workspacePath}<br />Identity: {opener?.workspaceIdentity?.trim() || props.workspacePath}</p>
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all text-ui-sm">{review.prompt}</pre>
        {stale || !routeReady ? <p role="alert">The result or owning workspace changed. Close this review and review it again.</p> : null}
        <Button disabled={stale || !routeReady || accepted} onClick={openDraft}>Open investigation draft</Button>
        <Button variant="ghost" onClick={() => setReview(null)}>Cancel</Button>
      </DialogContent>
    </Dialog> : null}
  </section>;
}
