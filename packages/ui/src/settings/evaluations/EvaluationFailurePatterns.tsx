// Settings → Evaluations → Failure patterns (specs/failure-cohort-proposals.md): repeated failures of
// the latest runs with their evidence, and proposals drafted on request. Proposals are never applied.
import { useCallback, useEffect, useState } from "react";
import { Copy, FileText, Sparkles } from "lucide-react";
import type { IEvaluationService } from "@orvlet/services";
import {
  formatProposalText,
  type FailureCohort,
  type ImprovementProposal,
} from "@orvlet/shared/evaluation-insights";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

type PatternService = Pick<IEvaluationService, "listFailurePatterns" | "draftProposal" | "decideProposal" | "onDidChangeRun">;

const STATUS_LABEL: Record<ImprovementProposal["status"], string> = {
  pending_review: "Waiting for review",
  accepted: "Accepted",
  rejected: "Rejected",
};

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function EvaluationFailurePatterns({
  service,
  workspacePath,
  models,
  onOpenTranscript,
}: {
  service: PatternService;
  workspacePath: string;
  models: ReadonlyArray<{ id: string; label: string }>;
  onOpenTranscript: (path: string) => void;
}) {
  const [patterns, setPatterns] = useState<{ cohorts: FailureCohort[]; proposals: ImprovementProposal[] } | null>(null);
  const [model, setModel] = useState<string>("");
  const [drafting, setDrafting] = useState<string | null>(null);
  const load = useCallback(() => {
    void service.listFailurePatterns({ workspacePath }).then(setPatterns, (error: unknown) => toast(describe(error), { variant: "warning" }));
  }, [service, workspacePath]);
  useEffect(() => {
    load();
    const subscription = service.onDidChangeRun(() => load());
    return () => subscription.dispose();
  }, [load, service]);
  const chosenModel = model || models[0]?.id || "";

  const decide = (proposal: ImprovementProposal, decision: "accepted" | "rejected") =>
    void service.decideProposal({ workspacePath, proposalId: proposal.id, decision }).then(load);

  return (
    <SettingsSubsection
      title="Failure patterns"
      description="Failures that repeat in the latest 20 runs, with their evidence. A drafted proposal is only a suggestion: Orvlet never applies it."
    >
      {!patterns || patterns.cohorts.length === 0 ? (
        <SettingsRow label={patterns ? "No repeated failures" : "Loading…"} control={null} />
      ) : (
        <div className="space-y-4 px-4 py-3" data-evaluation-patterns="">
          <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
            Draft proposals with
            <Select value={chosenModel} onValueChange={(nextValue) => setModel(nextValue)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm">
<SelectValue />
</SelectTrigger>
<SelectContent>
              {models.map((entry) => (
                <SelectItem value={entry.id} key={entry.id}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectContent>
</Select>
          </label>
          {patterns.cohorts.map((cohort) => (
            <div key={cohort.key} className="space-y-2 rounded-md border border-border p-3" data-evaluation-cohort={cohort.key}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="break-words font-mono text-ui-sm text-foreground">{cohort.signature}</div>
                  <div className="text-ui-xs text-foreground-subtle">
                    {cohort.size} failures · cases {cohort.cases.join(", ")} · models {cohort.models.join(", ")}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={drafting !== null || !chosenModel}
                  onClick={() => {
                    setDrafting(cohort.key);
                    void service
                      .draftProposal({ workspacePath, cohortKey: cohort.key, model: chosenModel })
                      .then(load, (error: unknown) => toast(describe(error), { variant: "warning" }))
                      .finally(() => setDrafting(null));
                  }}
                >
                  <Sparkles className="size-3.5" />
                  {drafting === cohort.key ? "Drafting…" : "Draft proposal"}
                </Button>
              </div>
              <ul className="space-y-1 text-ui-xs">
                {cohort.evidence.slice(0, 5).map((entry, index) => (
                  <li key={`${entry.runId}:${index}`} className="flex items-start gap-2">
                    <span className="min-w-0 flex-1 break-words text-foreground-subtle">
                      {entry.caseName} · {entry.model}: {entry.detail || entry.status}
                    </span>
                    {entry.transcriptPath ? (
                      <button type="button" className="shrink-0 text-foreground-subtle underline" onClick={() => onOpenTranscript(entry.transcriptPath!)}>
                        <FileText className="inline size-3" /> Transcript
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
              {patterns.proposals
                .filter((proposal) => proposal.cohortKey === cohort.key)
                .map((proposal) => (
                  <ProposalCard key={proposal.id} proposal={proposal} onDecide={decide} />
                ))}
            </div>
          ))}
        </div>
      )}
      {patterns?.proposals
        .filter((proposal) => !patterns.cohorts.some((cohort) => cohort.key === proposal.cohortKey))
        .map((proposal) => (
          <div key={proposal.id} className="px-4 py-2">
            <ProposalCard proposal={proposal} onDecide={decide} />
          </div>
        ))}
    </SettingsSubsection>
  );
}

function ProposalCard({
  proposal,
  onDecide,
}: {
  proposal: ImprovementProposal;
  onDecide: (proposal: ImprovementProposal, decision: "accepted" | "rejected") => void;
}) {
  return (
    <div className="space-y-1 rounded-md bg-surface p-2 text-ui-sm" data-evaluation-proposal={proposal.status}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">
          {proposal.title} <span className="text-foreground-subtle">({proposal.kind})</span>
        </span>
        <span className="shrink-0 text-ui-xs text-foreground-subtle">{STATUS_LABEL[proposal.status]}</span>
      </div>
      <p className="whitespace-pre-wrap break-words text-foreground-subtle">{proposal.rationale}</p>
      <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md border border-border p-2 font-mono text-ui-xs text-foreground">
        {proposal.change}
      </pre>
      <div className="flex gap-2">
        {proposal.status === "pending_review" ? (
          <>
            <Button size="sm" variant="outline" onClick={() => onDecide(proposal, "accepted")}>
              Accept
            </Button>
            <Button size="sm" variant="ghost" onClick={() => onDecide(proposal, "rejected")}>
              Reject
            </Button>
          </>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            void navigator.clipboard.writeText(formatProposalText(proposal)).then(
              () => toast("Proposal copied"),
              () => toast("Could not copy the proposal", { variant: "warning" }),
            )
          }
        >
          <Copy className="size-3.5" />
          Copy
        </Button>
      </div>
    </div>
  );
}
