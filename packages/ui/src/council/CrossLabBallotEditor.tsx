// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Stage 2 Fault-Line Synthesis & Editable Motion Ballot review for 5x5 Cross-Lab Council.
import { useState } from "react";
import { Play, Plus, Trash2 } from "lucide-react";
import {
  CROSS_LAB_MAX_MOTIONS,
  type CrossLabFaultLineSynthesis,
  type CrossLabMotion,
  type CrossLabVotingRule,
} from "@orvlet/shared/model-comparisons";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";

interface CrossLabBallotEditorProps {
  synthesis: CrossLabFaultLineSynthesis;
  editable: boolean;
  busy: boolean;
  onApproveWave2: (motions: CrossLabMotion[]) => void;
}

function nextMotionId(motions: readonly CrossLabMotion[]): string {
  const used = new Set(motions.map((m) => m.id));
  for (let n = 1; n <= 99; n += 1) {
    const id = `M${n}`;
    if (!used.has(id)) return id;
  }
  return `M${motions.length + 1}`;
}

export function CrossLabBallotEditor({
  synthesis,
  editable,
  busy,
  onApproveWave2,
}: CrossLabBallotEditorProps) {
  const [motions, setMotions] = useState<CrossLabMotion[]>(() => synthesis.motions);
  const [error, setError] = useState("");

  function patchMotion(index: number, patch: Partial<CrossLabMotion>) {
    setMotions((current) => current.map((m, i) => (i === index ? { ...m, ...patch } : m)));
    setError("");
  }

  function addMotion() {
    if (motions.length >= CROSS_LAB_MAX_MOTIONS) return;
    setMotions((current) => [
      ...current,
      {
        id: nextMotionId(current),
        title: "",
        proposal: "",
        acceptanceGates: [],
        killSwitches: [],
        votingRule: "majority",
      },
    ]);
  }

  function submit() {
    const cleaned = motions.map((m) => ({
      ...m,
      title: m.title.trim(),
      proposal: m.proposal.trim(),
      acceptanceGates: m.acceptanceGates.map((g) => g.trim()).filter(Boolean),
      killSwitches: m.killSwitches.map((k) => k.trim()).filter(Boolean),
    }));
    if (cleaned.length === 0 || cleaned.some((m) => !m.title || !m.proposal)) {
      setError("Every motion needs a title and a clear proposal before launching Wave 2.");
      return;
    }
    setError("");
    onApproveWave2(cleaned);
  }

  return (
    <section className="space-y-4 rounded-xl border border-border bg-card p-4" data-testid="cross-lab-ballot-section">
      <div className="grid gap-4 @2xl:grid-cols-2">
        <div className="space-y-1.5">
          <h3 className="text-ui-base font-medium text-foreground">Wave-1 consensus</h3>
          {synthesis.consensusPoints.length > 0 ? (
            <ul className="list-disc space-y-1 pl-5 text-ui-sm text-foreground">
              {synthesis.consensusPoints.map((point, index) => (
                <li key={index} className="break-words">{point}</li>
              ))}
            </ul>
          ) : (
            <p className="text-ui-sm text-foreground-subtle">No explicit consensus points reported.</p>
          )}
        </div>
        <div className="space-y-1.5">
          <h3 className="text-ui-base font-medium text-foreground">Fault lines</h3>
          {synthesis.faultLines.length > 0 ? (
            <ul className="space-y-2 text-ui-sm">
              {synthesis.faultLines.map((line) => (
                <li key={line.id} className="rounded-lg border border-border bg-surface p-2.5">
                  <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                    <Badge variant="outline" className="font-mono tabular-nums">{line.id}</Badge>
                    <span>{line.topic}</span>
                  </div>
                  <p className="mt-1 text-ui-xs text-foreground-subtle">{line.decisiveQuestion}</p>
                  <ul className="mt-1.5 space-y-0.5 text-ui-xs text-foreground">
                    {line.sides.map((side, idx) => (
                      <li key={idx}>
                        <span className="font-mono text-foreground-subtle">{side.seatIds.join(", ")}</span>: {side.claim}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-ui-sm text-foreground-subtle">No peer fault lines identified.</p>
          )}
        </div>
      </div>

      <div className="space-y-2.5 border-t border-border pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-ui-base font-medium text-foreground">
              Binding motion ballot ({motions.length})
            </h3>
            <p className="text-ui-xs text-foreground-subtle">
              {editable
                ? "Review, edit, or add numbered motions before sending the ballot back into the seats for Wave 2 cross-examination."
                : "Locked motions submitted to Wave 2."}
            </p>
          </div>
          {editable ? (
            <Button type="button" size="sm" variant="outline" disabled={busy || motions.length >= CROSS_LAB_MAX_MOTIONS} onClick={addMotion}>
              <Plus className="size-3.5" aria-hidden /> Add motion
            </Button>
          ) : null}
        </div>

        <div className="space-y-2.5">
          {motions.map((motion, index) => (
            <div key={motion.id} className="space-y-2 rounded-lg border border-border bg-surface p-3" data-testid={`cross-lab-motion-edit-${motion.id}`}>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" className="font-mono tabular-nums">{motion.id}</Badge>
                {editable ? (
                  <>
                    <Input
                      aria-label={`${motion.id} title`}
                      className="min-w-48 flex-1"
                      value={motion.title}
                      maxLength={160}
                      placeholder="Motion title"
                      onChange={(event) => patchMotion(index, { title: event.target.value })}
                    />
                    <Select
                      value={motion.votingRule}
                      disabled={busy}
                      onValueChange={(value) => patchMotion(index, { votingRule: value as CrossLabVotingRule })}
                    >
                      <SelectTrigger size="sm" className="w-36" aria-label={`${motion.id} voting rule`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="majority">Majority</SelectItem>
                        <SelectItem value="supermajority">Supermajority (2/3)</SelectItem>
                        <SelectItem value="unanimous">Unanimous</SelectItem>
                      </SelectContent>
                    </Select>
                    {motions.length > 1 ? (
                      <Button type="button" size="icon-xs" variant="ghost-muted" aria-label={`Remove ${motion.id}`} onClick={() => setMotions((current) => current.filter((_, i) => i !== index))}>
                        <Trash2 className="size-3.5" aria-hidden />
                      </Button>
                    ) : null}
                  </>
                ) : (
                  <>
                    <span className="font-medium text-foreground">{motion.title}</span>
                    <Badge variant="outline">{motion.votingRule}</Badge>
                  </>
                )}
              </div>
              {editable ? (
                <>
                  <Textarea
                    aria-label={`${motion.id} proposal`}
                    rows={2}
                    value={motion.proposal}
                    maxLength={1200}
                    placeholder="Concrete proposal for YES / NO / AMEND voting"
                    onChange={(event) => patchMotion(index, { proposal: event.target.value })}
                  />
                  <div className="grid gap-2 @xl:grid-cols-2">
                    <Input
                      aria-label={`${motion.id} acceptance gates`}
                      value={motion.acceptanceGates.join("; ")}
                      placeholder="Acceptance gates (semicolon-separated)"
                      onChange={(event) => patchMotion(index, { acceptanceGates: event.target.value.split(";").map((s) => s.trim()) })}
                    />
                    <Input
                      aria-label={`${motion.id} kill-switches`}
                      value={motion.killSwitches.join("; ")}
                      placeholder="Kill-switches (semicolon-separated)"
                      onChange={(event) => patchMotion(index, { killSwitches: event.target.value.split(";").map((s) => s.trim()) })}
                    />
                  </div>
                </>
              ) : (
                <p className="text-ui-sm text-foreground">{motion.proposal}</p>
              )}
            </div>
          ))}
        </div>

        {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}

        {editable ? (
          <div className="flex justify-end">
            <Button type="button" disabled={busy} data-testid="cross-lab-approve-wave2" onClick={submit}>
              <Play className="size-4" aria-hidden /> Approve &amp; launch Wave 2
            </Button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
