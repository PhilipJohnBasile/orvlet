// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Model Library → Lineage & card dialog (specs/model-lineage-and-card-rows-2815-2816.md):
// reads `.orvlet-lineage.json` and `.orvlet-model-card.md` via `trainAndExport`, renders the
// derivation graph and generated card, and wires explicit step replay & replay verification.
import { useCallback, useEffect, useState } from "react";
import { CheckIcon, CopyIcon, GitBranchIcon, Loader2Icon, PlayIcon, ShieldCheckIcon } from "lucide-react";
import type {
  LineageReplayOutcome,
  ModelLineageView,
} from "@orvlet/shared/train-and-export";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";

const VERDICT_LABEL: Record<LineageReplayOutcome["result"], string> = {
  "byte-identical": "Byte-identical",
  "measured-equal": "Measured-equal",
  different: "Different",
  unverifiable: "Unverifiable",
};

export function ModelLineageDialog({
  model,
  onClose,
  onChanged,
}: {
  model: string;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const platform = usePlatform();
  const [view, setView] = useState<ModelLineageView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedCard, setCopiedCard] = useState(false);
  const [replayNames, setReplayNames] = useState<Record<string, string>>({});
  const [verifyTargets, setVerifyTargets] = useState<Record<string, string>>({});
  const [verdicts, setVerdicts] = useState<Record<string, LineageReplayOutcome>>({});
  const [busyNodeId, setBusyNodeId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!platform.trainAndExport) {
      setError("Model lineage is available only in the Orvlet desktop app.");
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const result = await platform.trainAndExport({ op: "modelLineage", model });
      if (!result.ok) {
        setError(result.error ?? "Could not read model lineage.");
        setView(null);
      } else {
        setView(result.modelLineage ?? { model, status: "none" });
      }
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
      setView(null);
    } finally {
      setLoading(false);
    }
  }, [model, platform]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCopyCard = async () => {
    if (!view?.card) return;
    try {
      await navigator.clipboard?.writeText(view.card);
      setCopiedCard(true);
      setTimeout(() => setCopiedCard(false), 1_500);
    } catch {
      setCopiedCard(false);
    }
  };

  const handleReplay = async (nodeId: string) => {
    if (!platform.trainAndExport) return;
    const nextName = (replayNames[nodeId] ?? `${model}-replay`).trim();
    if (!nextName) return;
    setBusyNodeId(nodeId);
    setError(null);
    setNotice(null);
    try {
      const result = await platform.trainAndExport({
        op: "replayLineageStep",
        model,
        nodeId,
        name: nextName,
      });
      if (!result.ok) {
        setError(result.error ?? "Replay step failed.");
        return;
      }
      setVerifyTargets((prev) => ({ ...prev, [nodeId]: nextName }));
      setNotice(`Started replay into "${nextName}".`);
      onChanged?.();
    } catch (replayError) {
      setError(replayError instanceof Error ? replayError.message : String(replayError));
    } finally {
      setBusyNodeId(null);
    }
  };

  const handleVerify = async (nodeId: string) => {
    if (!platform.trainAndExport) return;
    const replayModel = (verifyTargets[nodeId] ?? "").trim();
    if (!replayModel) return;
    setBusyNodeId(nodeId);
    setError(null);
    setNotice(null);
    try {
      const result = await platform.trainAndExport({
        op: "verifyLineageReplay",
        model,
        nodeId,
        replayModel,
      });
      if (!result.ok) {
        setError(result.error ?? "Verification failed.");
        return;
      }
      if (result.lineageReplay) {
        setVerdicts((prev) => ({ ...prev, [nodeId]: result.lineageReplay! }));
      }
    } catch (verifyError) {
      setError(verifyError instanceof Error ? verifyError.message : String(verifyError));
    } finally {
      setBusyNodeId(null);
    }
  };

  const nodes = view?.lineage?.nodes ?? [];
  const replayByNode = new Map((view?.replay ?? []).map((plan) => [plan.nodeId, plan]));

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="flex max-h-[85vh] max-w-3xl flex-col gap-4 overflow-y-auto"
        data-testid="model-lineage-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <GitBranchIcon className="size-4 text-foreground-subtle" aria-hidden="true" />
            <span>Model lineage &amp; card</span>
          </DialogTitle>
          <DialogDescription>
            Recorded provenance, recipes, licence findings, and deterministic step replay for{" "}
            <span className="font-mono">{model}</span>.
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
            <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            Reading lineage record…
          </p>
        ) : null}

        {error ? (
          <p role="alert" className="text-ui-sm text-destructive" data-testid="model-lineage-error">
            {error}
          </p>
        ) : null}

        {notice ? (
          <p role="status" className="text-ui-sm text-foreground-subtle" data-testid="model-lineage-notice">
            {notice}
          </p>
        ) : null}

        {!loading && view?.status === "none" ? (
          <div className="space-y-1 rounded-lg border border-border bg-surface p-3 text-ui-sm text-foreground-subtle" data-testid="model-lineage-empty">
            <p className="font-medium text-foreground">No lineage record yet</p>
            <p>
              Orvlet writes a lineage graph and generated model card automatically when a model is
              derived locally through fuse, quantize, convert, prune, palettize, or GGUF export.
            </p>
          </div>
        ) : null}

        {!loading && view?.status === "recorded" && view.lineage ? (
          <div className="space-y-4">
            <section className="space-y-2" aria-label="Lineage steps">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-ui-base font-medium text-foreground">
                  Derivation graph ({nodes.length} {nodes.length === 1 ? "step" : "steps"})
                </h3>
                {view.lineage.licenseCheck ? (
                  <Badge
                    variant={view.lineage.licenseCheck.verdict === "allow" ? "secondary" : "outline"}
                    data-testid="model-lineage-license-verdict"
                  >
                    Licence check: {view.lineage.licenseCheck.verdict}
                  </Badge>
                ) : null}
              </div>

              <ol className="space-y-2" data-testid="model-lineage-nodes">
                {nodes.map((node) => {
                  const plan = replayByNode.get(node.id);
                  const verdict = verdicts[node.id];
                  const isBusy = busyNodeId === node.id;
                  return (
                    <li
                      key={node.id}
                      className="space-y-2 rounded-lg border border-border bg-card p-3 text-ui-sm"
                      data-testid="model-lineage-node"
                      data-node-id={node.id}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline">{node.kind}</Badge>
                        <span className="font-medium text-foreground">{node.label}</span>
                        {node.sha256 ? (
                          <span className="font-mono text-ui-xs text-foreground-subtle" title={node.sha256}>
                            sha256:{node.sha256.slice(0, 12)}
                          </span>
                        ) : node.hashReason ? (
                          <span className="text-ui-xs text-foreground-subtle">{node.hashReason}</span>
                        ) : null}
                      </div>

                      {node.scores.length > 0 ? (
                        <div className="flex flex-wrap gap-2 text-ui-xs text-foreground-subtle">
                          {node.scores.map((score, idx) => (
                            <span key={`${score.subject}:${score.metric}:${idx}`} className="font-mono">
                              {score.subject} · {score.metric}: {score.value ?? "n/a"} {score.unit}
                            </span>
                          ))}
                        </div>
                      ) : null}

                      {plan ? (
                        plan.replayable ? (
                          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
                            <Input
                              aria-label={`Replay output name for ${node.label}`}
                              placeholder={`${model}-replay`}
                              className="h-7 w-48 font-mono text-ui-xs"
                              value={replayNames[node.id] ?? ""}
                              disabled={isBusy}
                              data-testid={`model-lineage-replay-name-${node.id}`}
                              onChange={(event) =>
                                setReplayNames((prev) => ({ ...prev, [node.id]: event.target.value }))
                              }
                            />
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={isBusy}
                              data-testid={`model-lineage-replay-${node.id}`}
                              onClick={() => void handleReplay(node.id)}
                            >
                              {isBusy ? <Loader2Icon className="size-3 animate-spin" aria-hidden="true" /> : <PlayIcon className="size-3" aria-hidden="true" />}
                              Replay step
                            </Button>
                            <Input
                              aria-label={`Replay model ID to verify for ${node.label}`}
                              placeholder="Replayed model ID"
                              className="h-7 w-44 font-mono text-ui-xs"
                              value={verifyTargets[node.id] ?? ""}
                              disabled={isBusy}
                              data-testid={`model-lineage-verify-target-${node.id}`}
                              onChange={(event) =>
                                setVerifyTargets((prev) => ({ ...prev, [node.id]: event.target.value }))
                              }
                            />
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              disabled={isBusy || !(verifyTargets[node.id] ?? "").trim()}
                              data-testid={`model-lineage-verify-${node.id}`}
                              onClick={() => void handleVerify(node.id)}
                            >
                              <ShieldCheckIcon className="size-3" aria-hidden="true" />
                              Verify replay
                            </Button>
                          </div>
                        ) : (
                          <p className="text-ui-xs text-foreground-subtle">
                            Not replayable: {plan.reason}
                          </p>
                        )
                      ) : null}

                      {verdict ? (
                        <div
                          className="flex flex-wrap items-center gap-2 rounded-md bg-surface px-2.5 py-1.5 text-ui-xs"
                          data-testid={`model-lineage-verdict-${node.id}`}
                        >
                          <Badge variant={verdict.result === "different" ? "destructive" : "secondary"}>
                            {VERDICT_LABEL[verdict.result]}
                          </Badge>
                          <span className="text-foreground">{verdict.message}</span>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            </section>

            {view.card ? (
              <section className="space-y-2 border-t border-border pt-3" aria-label="Generated model card">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-ui-base font-medium text-foreground">Generated model card</h3>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="model-lineage-copy-card"
                    onClick={() => void handleCopyCard()}
                  >
                    {copiedCard ? <CheckIcon className="size-3" aria-hidden="true" /> : <CopyIcon className="size-3" aria-hidden="true" />}
                    {copiedCard ? "Copied" : "Copy Markdown"}
                  </Button>
                </div>
                <pre
                  className="max-h-60 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-surface p-3 font-mono text-ui-xs text-foreground"
                  data-testid="model-lineage-card"
                >
                  {view.card}
                </pre>
              </section>
            ) : null}
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
