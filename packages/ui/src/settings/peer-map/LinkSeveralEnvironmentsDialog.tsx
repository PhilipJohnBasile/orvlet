// Batch linking & transitive peer pairing broker dialog (specs/peer-environments.md):
// links multiple peer environments in one operation with per-machine progress and partial-failure
// retry, and lets a user request a 3-minute, single-use brokered pairing code via a full-access peer.
import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import {
  LINK_ACCESS_MODES,
  summarizeBatchLinkOutcomes,
  type BatchLinkItemOutcome,
  type ClientTransitivePairingRequest,
  type ClientTransitivePairingResult,
  type LinkAccessMode,
  type PeerEnvironmentView,
  type PeerEnvironmentsAction,
  type PeerEnvironmentsState,
} from "@orvlet/shared/peer-environments";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { TransitivePairingBrokerPanel } from "./TransitivePairingBrokerPanel.js";

const LINK_ACCESS_LABELS: Record<LinkAccessMode, string> = {
  full: "Full: can change any thread",
  limited: "Limited: only threads the link started",
  read: "Read only",
};

export interface BatchLinkCandidateRow {
  id: string;
  label: string;
  address: string;
  code: string;
  fingerprint?: string;
}

export interface LinkSeveralEnvironmentsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  state: PeerEnvironmentsState;
  initialMode?: "batch" | "transitive";
  initialBrokerId?: string | null;
  initialTargetLabel?: string;
  initialCandidates?: readonly BatchLinkCandidateRow[];
  onLinkPeer: (action: Extract<PeerEnvironmentsAction, { type: "add" }>) => Promise<void>;
  onBrokerTransitive?: (request: ClientTransitivePairingRequest) => Promise<ClientTransitivePairingResult>;
}

export function LinkSeveralEnvironmentsDialog({
  open,
  onOpenChange,
  state,
  initialMode = "batch",
  initialBrokerId = null,
  initialTargetLabel = "",
  initialCandidates = [],
  onLinkPeer,
  onBrokerTransitive,
}: LinkSeveralEnvironmentsDialogProps) {
  const [mode, setMode] = useState<"batch" | "transitive">(initialMode);
  const [rows, setRows] = useState<BatchLinkCandidateRow[]>([...initialCandidates]);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set(initialCandidates.map((r) => r.id)));
  const [draftAddress, setDraftAddress] = useState("");
  const [draftCode, setDraftCode] = useState("");
  const [draftName, setDraftName] = useState("");
  const [access, setAccess] = useState<LinkAccessMode>("limited");
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, BatchLinkItemOutcome>>(() => new Map());
  const [running, setRunning] = useState(false);
  const inFlightRef = useRef(false);

  const fullPeers: PeerEnvironmentView[] = useMemo(
    () => state.environments.filter((env) => env.connected && env.link?.state === "active" && env.link.access === "full"),
    [state.environments],
  );
  const [brokerId, setBrokerId] = useState<string>(initialBrokerId ?? fullPeers[0]?.id ?? "");
  const [brokerPurpose, setBrokerPurpose] = useState<"peer-link" | "client">("peer-link");
  const [brokerAccess, setBrokerAccess] = useState<LinkAccessMode>("limited");
  const [targetLabel, setTargetLabel] = useState(initialTargetLabel);
  const [brokerBusy, setBrokerBusy] = useState(false);
  const [brokerResult, setBrokerResult] = useState<ClientTransitivePairingResult | null>(null);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    if (initialBrokerId) setBrokerId(initialBrokerId);
    else if (!brokerId && fullPeers[0]) setBrokerId(fullPeers[0].id);
    if (initialTargetLabel) setTargetLabel(initialTargetLabel);
  }, [open, initialMode, initialBrokerId, initialTargetLabel, brokerId, fullPeers]);

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen && (running || brokerBusy)) return;
    onOpenChange(nextOpen);
    if (!nextOpen) {
      setDraftAddress("");
      setDraftCode("");
      setDraftName("");
      setOutcomes(new Map());
      setBrokerResult(null);
    }
  };

  const addCandidateRow = () => {
    const address = draftAddress.trim();
    const code = draftCode.trim();
    if (!address || code.length < 4) return;
    const id = `cand-${rows.length + 1}-${Date.now()}`;
    const label = draftName.trim() || address.replace(/^https?:\/\//iu, "").split(/[/?#]/u)[0] || "Peer machine";
    setRows((current) => [...current, { id, label, address, code }]);
    setSelectedIds((current) => new Set(current).add(id));
    setDraftAddress("");
    setDraftCode("");
    setDraftName("");
  };

  const removeCandidateRow = (id: string) => {
    setRows((current) => current.filter((row) => row.id !== id));
    setSelectedIds((current) => {
      const next = new Set(current);
      next.delete(id);
      return next;
    });
    setOutcomes((current) => {
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  };

  const selectable = rows.filter((row) => outcomes.get(row.id)?.status !== "linked");
  const chosen = selectable.filter((row) => selectedIds.has(row.id));
  const summary = useMemo(() => summarizeBatchLinkOutcomes([...outcomes.values()]), [outcomes]);

  const runBatch = async () => {
    if (inFlightRef.current || chosen.length === 0) return;
    inFlightRef.current = true;
    setRunning(true);
    const nextOutcomes = new Map(outcomes);
    for (const row of chosen) {
      nextOutcomes.set(row.id, { id: row.id, label: row.label, status: "pending" });
    }
    setOutcomes(new Map(nextOutcomes));

    const failedIds: string[] = [];
    for (const row of chosen) {
      nextOutcomes.set(row.id, { id: row.id, label: row.label, status: "linking" });
      setOutcomes(new Map(nextOutcomes));
      try {
        await onLinkPeer({
          type: "add",
          address: row.address,
          ...(row.fingerprint ? { fingerprint: row.fingerprint } : {}),
          code: row.code,
          name: row.label,
          linkAccess: access,
        });
        nextOutcomes.set(row.id, { id: row.id, label: row.label, status: "linked", linkAccess: access, linkState: "active" });
      } catch (error: unknown) {
        const message =
          error instanceof Error
            ? error.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/u, "")
            : "Could not link this machine.";
        nextOutcomes.set(row.id, { id: row.id, label: row.label, status: "failed", error: message });
        failedIds.push(row.id);
      }
      setOutcomes(new Map(nextOutcomes));
    }

    setSelectedIds(new Set(failedIds));
    inFlightRef.current = false;
    setRunning(false);
  };

  const runTransitiveBroker = async () => {
    if (!onBrokerTransitive || !brokerId || brokerBusy) return;
    setBrokerBusy(true);
    setBrokerResult(null);
    try {
      const result = await onBrokerTransitive({
        viaEnvironmentId: brokerId,
        purpose: brokerPurpose,
        ...(brokerPurpose === "peer-link" ? { linkAccess: brokerAccess } : {}),
        ...(targetLabel.trim() ? { targetLabel: targetLabel.trim() } : {}),
      });
      setBrokerResult(result);
    } catch (error: unknown) {
      setBrokerResult({
        ok: false,
        error: error instanceof Error ? error.message : "Could not request a brokered pairing code.",
      });
    } finally {
      setBrokerBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="max-w-lg" data-testid="link-several-dialog">
        <DialogHeader>
          <DialogTitle>Link peer environments</DialogTitle>
          <DialogDescription>
            Link several local or Tailscale machines in one step, or broker a 3-minute single-use code through an existing full-access peer.
          </DialogDescription>
        </DialogHeader>

        <SegmentedControl
          label="Link mode"
          value={mode}
          onValueChange={setMode}
          testId="link-several-mode"
          options={[
            { value: "batch", label: "Batch link", testId: "link-several-mode-batch" },
            { value: "transitive", label: "Transitive via peer", testId: "link-several-mode-transitive" },
          ]}
        />

        {mode === "batch" ? (
          <div className="space-y-3" data-testid="link-several-batch-panel">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_9rem]">
              <Input aria-label="Target environment link" placeholder="https://192.168.1.20:47831/#fp=…" value={draftAddress} disabled={running} data-testid="batch-add-address" onChange={(event) => setDraftAddress(event.target.value)} />
              <Input aria-label="Target pairing code" placeholder="Pairing code" value={draftCode} disabled={running} data-testid="batch-add-code" onChange={(event) => setDraftCode(event.target.value)} />
            </div>
            <div className="flex items-center gap-2">
              <Input aria-label="Target machine name" placeholder="Machine name (optional)" value={draftName} disabled={running} className="flex-1" data-testid="batch-add-name" onChange={(event) => setDraftName(event.target.value)} />
              <Button type="button" size="sm" variant="outline" disabled={running || !draftAddress.trim() || draftCode.trim().length < 4} data-testid="batch-add-row" onClick={addCandidateRow}>
                <Plus className="size-3.5" />
                Add machine
              </Button>
            </div>

            {rows.length > 0 ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-ui-sm">
                  <span className="font-medium text-foreground">Machines ({rows.length})</span>
                  <Button type="button" size="sm" variant="ghost" disabled={running || selectable.length === 0} onClick={() => setSelectedIds(chosen.length === selectable.length ? new Set() : new Set(selectable.map((row) => row.id)))}>
                    {chosen.length === selectable.length && selectable.length > 0 ? "Select none" : "Select all"}
                  </Button>
                </div>
                <ul className="max-h-48 divide-y divide-border overflow-y-auto rounded-lg border border-border bg-card" data-testid="batch-candidate-list">
                  {rows.map((row) => {
                    const outcome = outcomes.get(row.id);
                    const done = outcome?.status === "linked";
                    return (
                      <li key={row.id} className="flex items-center gap-2.5 px-3 py-2" data-testid={`batch-row-${row.id}`}>
                        <Checkbox
                          checked={!done && selectedIds.has(row.id)}
                          disabled={running || done}
                          aria-label={`Select ${row.label}`}
                          onCheckedChange={(checked) =>
                            setSelectedIds((current) => {
                              const next = new Set(current);
                              if (checked === true) next.add(row.id);
                              else next.delete(row.id);
                              return next;
                            })
                          }
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-ui-sm font-medium text-foreground">{row.label}</div>
                          <div className="truncate font-mono text-ui-xs text-foreground-subtle">{row.address}</div>
                          {outcome?.status === "failed" && outcome.error ? (
                            <div className="text-ui-xs text-destructive" data-testid={`batch-row-error-${row.id}`}>
                              {outcome.error}
                            </div>
                          ) : null}
                        </div>
                        {outcome ? (
                          <Badge variant={outcome.status === "failed" ? "destructive" : outcome.status === "linked" ? "secondary" : "outline"} data-testid={`batch-row-status-${row.id}`}>
                            {outcome.status === "linking" ? "Linking…" : outcome.status === "linked" ? "Linked" : outcome.status === "failed" ? "Failed" : "Pending"}
                          </Badge>
                        ) : (
                          <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove ${row.label}`} disabled={running} onClick={() => removeCandidateRow(row.id)}>
                            <Trash2 className="size-3.5" />
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : (
              <p className="rounded-lg border border-border bg-surface px-3 py-2.5 text-ui-sm text-foreground-subtle">
                Add one or more machines with their pinned address and pairing code to link them together.
              </p>
            )}

            <div className="flex items-center justify-between gap-2">
              <span className="text-ui-sm font-medium text-foreground">Access ceiling</span>
              <Select value={access} onValueChange={(value) => setAccess(value as LinkAccessMode)} disabled={running}>
                <SelectTrigger size="default" aria-label="Batch link access" className="w-60 justify-between" data-testid="batch-access-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {LINK_ACCESS_MODES.map((option) => (
                    <SelectItem key={option} value={option}>
                      {LINK_ACCESS_LABELS[option]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {outcomes.size > 0 && !running ? (
              <p role="status" className="text-ui-sm text-foreground-subtle" data-testid="batch-summary">
                {summary.failed === 0
                  ? `Linked ${summary.linked} machine${summary.linked === 1 ? "" : "s"}.`
                  : `Linked ${summary.linked} of ${summary.total}. Failed machines stay selected so you can retry them.`}
              </p>
            ) : null}
          </div>
        ) : (
          <TransitivePairingBrokerPanel
            fullPeers={fullPeers}
            brokerId={brokerId}
            onBrokerIdChange={setBrokerId}
            purpose={brokerPurpose}
            onPurposeChange={setBrokerPurpose}
            access={brokerAccess}
            onAccessChange={setBrokerAccess}
            targetLabel={targetLabel}
            onTargetLabelChange={setTargetLabel}
            busy={brokerBusy}
            result={brokerResult}
          />
        )}

        <DialogFooter>
          <Button type="button" variant="outline" disabled={running || brokerBusy} onClick={() => handleClose(false)}>
            {outcomes.size > 0 || brokerResult?.ok ? "Done" : "Cancel"}
          </Button>
          {mode === "batch" ? (
            <Button type="button" disabled={running || chosen.length === 0 || !state.linksEnabled} data-testid="batch-submit" onClick={() => void runBatch()}>
              {running ? "Linking…" : `Link ${chosen.length} machine${chosen.length === 1 ? "" : "s"}`}
            </Button>
          ) : (
            <Button type="button" disabled={brokerBusy || !brokerId || !onBrokerTransitive || !state.linksEnabled} data-testid="transitive-broker-submit" onClick={() => void runTransitiveBroker()}>
              {brokerBusy ? "Requesting…" : "Mint 3-minute code"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
