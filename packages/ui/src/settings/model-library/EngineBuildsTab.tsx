/**
 * Model library → Engine builds (specs/agent-built-inference-engines.md, "Local Host service, window
 * and agent tool"): the user's view of engine-build runs on this Mac. Creating a run, selecting,
 * serving, stopping and resuming are user actions here; the agent's EngineBuild tool can only read,
 * propose and evaluate. Nothing starts on mount.
 */
import { useState } from "react";
import type { EngineBuildCandidateView, EngineBuildRunView } from "@orvlet/shared/engine-builds-host";
import { ENGINE_BUILD_DEFAULT_BUDGETS, ENGINE_BUILD_DEFAULT_CRITERIA, ENGINE_BUILD_DEFAULT_WORKLOADS } from "@orvlet/shared/engine-builds-host";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { useEngineBuilds } from "./useEngineBuilds.js";

function attemptLabel(candidate: EngineBuildCandidateView): string {
  switch (candidate.attempt) {
    case undefined:
      return "Not evaluated";
    case "running":
      return "Evaluating…";
    case "interrupted":
      return "Interrupted (the Host stopped during the attempt)";
    case "timed_out":
      return "Timed out";
    default:
      return candidate.attempt[0]!.toUpperCase() + candidate.attempt.slice(1);
  }
}

function CandidateRow({
  run,
  candidate,
  busy,
  act,
}: {
  run: EngineBuildRunView;
  candidate: EngineBuildCandidateView;
  busy: string | null;
  act: ReturnType<typeof useEngineBuilds>["act"];
}) {
  const selected = run.selection?.candidateId === candidate.candidateId;
  const active = run.status === "active";
  return (
    <li className="space-y-1 rounded-lg border border-border p-3" data-testid="engine-build-candidate" data-candidate-id={candidate.candidateId}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-ui-sm text-foreground">{candidate.candidateId}</span>
        <Badge variant="outline">{candidate.kind}</Badge>
        <Badge variant="outline" data-testid="engine-build-candidate-author">{candidate.author}</Badge>
        <Badge variant={candidate.eligible ? "secondary" : "outline"} data-testid="engine-build-candidate-status">
          {attemptLabel(candidate)}
          {candidate.eligible !== undefined ? (candidate.eligible ? " · eligible" : " · not eligible") : ""}
        </Badge>
        {candidate.sealed ? <Badge variant="outline">sealed</Badge> : null}
        {selected ? <Badge variant="secondary" data-testid="engine-build-selected">selected</Badge> : null}
      </div>
      <p className="text-ui-xs text-foreground-subtle">{candidate.rationale}</p>
      <p className="font-mono text-ui-xs text-foreground-subtle">profile {JSON.stringify(candidate.profile)}</p>
      {candidate.gates ? (
        <p className="text-ui-xs text-foreground-subtle" data-testid="engine-build-gates">
          {Object.entries(candidate.gates)
            .map(([name, gate]) => `${name}: ${gate.passed ? "pass" : "fail"}`)
            .join(" · ")}
          {candidate.medianDecodeTokensPerSecond !== undefined
            ? ` · ${candidate.medianDecodeTokensPerSecond.toFixed(1)} tok/s (${candidate.decodeVersusBaseline?.toFixed(3)}× baseline)`
            : ""}
        </p>
      ) : null}
      {candidate.attemptError ? <p className="text-ui-xs text-warning">{candidate.attemptError.slice(0, 400)}</p> : null}
      <div className="flex flex-wrap gap-2">
        {active && candidate.attempt !== "running" ? (
          <Button type="button" size="sm" variant="outline" disabled={busy !== null || run.evaluating !== undefined || run.serving !== undefined} data-testid="engine-build-evaluate"
            onClick={() => void act("evaluate", { op: "evaluate", runId: run.runId, candidateId: candidate.candidateId })}>
            Evaluate
          </Button>
        ) : null}
        {candidate.attempt === "running" ? (
          <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="engine-build-cancel"
            onClick={() => void act("cancel", { op: "cancelEvaluation", runId: run.runId })}>
            Cancel evaluation
          </Button>
        ) : null}
        {candidate.eligible !== undefined && !candidate.sealed ? (
          <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="engine-build-seal"
            onClick={() => void act("seal", { op: "seal", runId: run.runId, candidateId: candidate.candidateId })}>
            Seal
          </Button>
        ) : null}
        {candidate.sealed && !selected ? (
          <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="engine-build-select"
            onClick={() => void act("select", { op: "select", runId: run.runId, candidateId: candidate.candidateId })}>
            Select
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function RunDetail({ run, busy, act, chat }: { run: EngineBuildRunView; busy: string | null; act: ReturnType<typeof useEngineBuilds>["act"]; chat: { text: string; finishReason: string } | null }) {
  const [prompt, setPrompt] = useState("Name one color of light in one word. /no_think");
  const [reason, setReason] = useState("");
  return (
    <div className="space-y-3" data-testid="engine-build-run" data-run-id={run.runId} data-status={run.status}>
      <SettingsGroupCard>
        <div className="space-y-1 px-4 py-3 text-ui-sm">
          <div className="font-medium text-foreground">Run {run.runId} · {run.status}</div>
          <div className="break-all font-mono text-ui-xs text-foreground-subtle">{run.modelPath}</div>
          <div className="text-ui-xs text-foreground-subtle">
            {run.chip} · checkpoint {run.checkpointDigest.slice(0, 12)}… · engine {run.engineSha256.slice(0, 12)}… · decode ceiling {run.decodeCeilingTokensPerSecond.toFixed(0)} tok/s
          </div>
          <div className="text-ui-xs text-foreground-subtle" data-testid="engine-build-budgets">
            {run.candidates.filter((item) => item.kind === "candidate").length}/{run.budgets.maxCandidates} candidates · {run.budgets.attemptsUsed}/{run.budgets.maxAttempts} attempts · segments {run.segments.length}
          </div>
          <div className="text-ui-xs text-foreground-subtle">Workloads: {run.workloads.map((workload) => `${workload.id} (${workload.maxTokens} tokens ×${workload.repetitions})`).join(", ")}</div>
        </div>
      </SettingsGroupCard>
      <ul className="space-y-2">
        {run.candidates.map((candidate) => (
          <CandidateRow key={candidate.candidateId} run={run} candidate={candidate} busy={busy} act={act} />
        ))}
      </ul>
      <SettingsGroupCard>
        <div className="space-y-2 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            {run.selection && !run.serving ? (
              <Button type="button" size="sm" disabled={busy !== null || run.evaluating !== undefined} data-testid="engine-build-serve"
                onClick={() => void act("serve", { op: "serve", runId: run.runId })}>
                Serve selected candidate
              </Button>
            ) : null}
            {run.serving ? (
              <>
                <span className="text-ui-sm text-foreground" data-testid="engine-build-serving">
                  Serving {run.serving.candidateId} at {run.serving.baseUrl}
                </span>
                <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="engine-build-stop-serving"
                  onClick={() => void act("stopServing", { op: "stopServing", runId: run.runId })}>
                  Stop serving
                </Button>
                {run.provider ? (
                  <span className="text-ui-sm text-foreground-subtle" data-testid="engine-build-provider">
                    Model provider: {run.provider.providerName}
                  </span>
                ) : (
                  <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="engine-build-use-as-provider"
                    onClick={() => void act("useAsProvider", { op: "useAsProvider", runId: run.runId })}>
                    Use as model provider
                  </Button>
                )}
              </>
            ) : null}
          </div>
          {run.serving ? (
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex min-w-64 flex-1 flex-col gap-1 text-ui-xs text-foreground-subtle">
                Chat with the served candidate
                <Input value={prompt} aria-label="Engine build chat prompt" onChange={(event) => setPrompt(event.target.value)} />
              </label>
              <Button type="button" size="sm" variant="outline" disabled={busy !== null || !prompt.trim()} data-testid="engine-build-chat"
                onClick={() => void act("chat", { op: "chat", runId: run.runId, prompt })}>
                Send
              </Button>
            </div>
          ) : null}
          {chat ? (
            <p className="whitespace-pre-wrap text-ui-sm text-foreground" data-testid="engine-build-chat-reply">{chat.text}</p>
          ) : null}
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-64 flex-1 flex-col gap-1 text-ui-xs text-foreground-subtle">
              Reason (stop or resume)
              <Input value={reason} aria-label="Engine build reason" onChange={(event) => setReason(event.target.value)} />
            </label>
            {run.status === "active" ? (
              <Button type="button" size="sm" variant="outline" disabled={busy !== null || !reason.trim() || run.evaluating !== undefined} data-testid="engine-build-stop"
                onClick={() => void act("stop", { op: "stop", runId: run.runId, reason })}>
                Stop run
              </Button>
            ) : (
              <Button type="button" size="sm" variant="outline" disabled={busy !== null || !reason.trim()} data-testid="engine-build-resume"
                onClick={() => void act("resume", { op: "resume", runId: run.runId, reason })}>
                Resume run
              </Button>
            )}
          </div>
        </div>
      </SettingsGroupCard>
    </div>
  );
}

export function EngineBuildsTab({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath: string | null;
  workspaceIdentity: string | null;
  onReveal?: (path: string) => void;
}) {
  const platform = usePlatform();
  const builds = useEngineBuilds();
  const [modelPath, setModelPath] = useState("");
  const [contextTokens, setContextTokens] = useState("4096");
  const { run, runs, busy, error, act, openRun, availability, chat } = builds;
  return (
    <div className="space-y-4" data-testid="engine-builds-tab">
      <p className="text-ui-sm text-foreground-subtle">
        An engine-build run freezes one local checkpoint, this Mac and fixed workloads, then compares engine profiles against
        the baseline on identical inputs. Your agent can propose and evaluate candidates with its EngineBuild tool; only you
        create runs, select a sealed eligible candidate and serve it. Nothing is downloaded.
      </p>
      {availability && !availability.available ? (
        <p className="text-ui-sm text-warning" data-testid="engine-builds-unavailable">{availability.reason}</p>
      ) : null}
      {error ? (
        <p className="text-ui-sm text-destructive" role="alert" data-testid="engine-builds-error">{error}</p>
      ) : null}
      <SettingsGroupCard>
        <div className="space-y-2 px-4 py-3">
          <div className="text-ui-sm font-medium text-foreground">New run</div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-64 flex-1 flex-col gap-1 text-ui-xs text-foreground-subtle">
              Local MLX checkpoint folder
              <Input value={modelPath} aria-label="Engine build checkpoint folder" onChange={(event) => setModelPath(event.target.value)} />
            </label>
            <label className="flex w-36 flex-col gap-1 text-ui-xs text-foreground-subtle">
              Context tokens
              <Input value={contextTokens} inputMode="numeric" aria-label="Engine build context tokens" onChange={(event) => setContextTokens(event.target.value)} />
            </label>
            <Button type="button" size="sm" variant="outline" disabled={busy !== null}
              onClick={() => void platform.selectDirectory().then((chosen) => { if (chosen) setModelPath(chosen); })}>
              Choose…
            </Button>
            <Button type="button" size="sm" disabled={busy !== null || !modelPath.trim() || !workspacePath} data-testid="engine-build-create"
              onClick={() => void act("create", {
                op: "createRun",
                workspacePath: workspacePath!,
                ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
                modelPath: modelPath.trim(),
                ...(Number.isInteger(Number(contextTokens)) ? { contextTokens: Number(contextTokens) } : {}),
              })}>
              Create run
            </Button>
          </div>
          <p className="text-ui-xs text-foreground-subtle">
            Frozen with the run: {ENGINE_BUILD_DEFAULT_WORKLOADS.length} workloads ({ENGINE_BUILD_DEFAULT_WORKLOADS.map((workload) => `${workload.maxTokens} tokens ×${workload.repetitions}`).join(", ")}),
            outputs {ENGINE_BUILD_DEFAULT_CRITERIA.exactness} versus the baseline, repeatable, peak memory at most {ENGINE_BUILD_DEFAULT_CRITERIA.maxPeakMemoryBytes / 2 ** 30} GiB,
            decode at least {ENGINE_BUILD_DEFAULT_CRITERIA.minDecodeFractionOfBaseline}× the baseline; budgets {ENGINE_BUILD_DEFAULT_BUDGETS.maxCandidates} candidates,
            {" "}{ENGINE_BUILD_DEFAULT_BUDGETS.maxAttempts} attempts, {ENGINE_BUILD_DEFAULT_BUDGETS.attemptDeadlineSeconds} s per attempt. The run belongs to the current project{workspacePath ? "" : " (open a project first)"}.
          </p>
        </div>
      </SettingsGroupCard>
      {runs.length ? (
        <div className="flex flex-wrap gap-2" data-testid="engine-build-runs">
          {runs.map((item) => (
            <Button key={item.runId} type="button" size="sm" variant={run?.runId === item.runId ? "secondary" : "outline"} data-testid="engine-build-run-item"
              onClick={() => void openRun(item.runId)}>
              {item.runId} · {item.status} · {item.candidates} candidate{item.candidates === 1 ? "" : "s"}
            </Button>
          ))}
        </div>
      ) : (
        <p className="text-ui-sm text-foreground-subtle" data-testid="engine-builds-empty">No engine-build runs yet.</p>
      )}
      {run ? (
        <>
          <div className="flex gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={busy !== null} data-testid="engine-build-refresh" onClick={() => void openRun(run.runId)}>
              Refresh
            </Button>
          </div>
          <RunDetail run={run} busy={busy} act={act} chat={chat} />
        </>
      ) : null}
    </div>
  );
}
