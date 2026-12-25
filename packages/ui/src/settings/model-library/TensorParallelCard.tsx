import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import {
  describeTensorParallelFailure,
  describeTensorParallelPlan,
  tensorParallelLinkWarnings,
  type TensorParallelBackend,
  type TensorParallelConfig,
  type TensorParallelState,
} from "@orvlet/shared/tensor-parallel";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { formatBytes } from "./modelLibraryShared.js";
import { useTensorParallel } from "./useTensorParallel.js";

const rate = (value: number | undefined) => (value === undefined || !Number.isFinite(value) ? "—" : `${value.toFixed(1)} tok/s`);
const ms = (value: number | undefined) => (value === undefined || !Number.isFinite(value) ? "—" : `${value.toFixed(2)} ms`);
const seconds = (value: number | undefined) => (value === undefined || !Number.isFinite(value) ? "—" : `${value.toFixed(3)} s`);

function stateText(state: TensorParallelState | undefined): string {
  if (!state) return "Reading…";
  switch (state.process) {
    case "unavailable": return state.detail ?? "The Orvlet Engine is not included in this build.";
    case "stopped": return "Not serving. Nothing listens until you press Start serving.";
    case "joining": return state.detail ?? "Waiting for the other ranks to join the group.";
    case "serving": return `Serving ${state.model ?? "the model"} through ${state.config?.backend === "jaccl" ? "JACCL RDMA" : "the authenticated ring"} at ${state.origin ?? "127.0.0.1"}.`;
    case "failed": return state.failure ? `Stopped. ${describeTensorParallelFailure(state.failure)}` : "Stopped after a failure.";
  }
}

/**
 * Settings → Model library → Engine: row 1633's tensor-parallel serving across explicitly paired Macs
 * (specs/orvlet-engine-distributed-tensor-parallel-row-1633.md, "Settings surface").
 */
export function TensorParallelCard({ active, visible }: { active: boolean; visible: boolean }) {
  const platform = useOptionalPlatform();
  const tp = useTensorParallel(platform, active && visible);
  const state = tp.state;
  const [backend, setBackend] = useState<TensorParallelBackend>(state?.config?.backend ?? "ring");
  const [groupFile, setGroupFile] = useState(state?.config?.groupFile ?? "");
  const [pskFile, setPskFile] = useState(state?.config?.pskFile ?? "");
  const [modelDir, setModelDir] = useState(state?.config?.modelDir ?? "");
  const [jacclDevicesFile, setJacclDevicesFile] = useState(state?.config?.jacclDevicesFile ?? "");
  const [jacclCoordinator, setJacclCoordinator] = useState(state?.config?.jacclCoordinator ?? "");
  const [profile, setProfile] = useState(true);
  const [reference, setReference] = useState(false);
  const [prompt, setPrompt] = useState("Name the three primary colors in one short sentence.");
  const [maxTokens, setMaxTokens] = useState("48");
  if (!tp.available) return null;

  const config: TensorParallelConfig = { backend, groupFile: groupFile.trim(), pskFile: pskFile.trim(), modelDir: modelDir.trim(),
    ...(backend === "jaccl" ? { jacclDevicesFile: jacclDevicesFile.trim(), jacclCoordinator: jacclCoordinator.trim() } : {}),
    profileCommunication: profile, reference };
  const linkWarnings = Array.from(new Set([...(state?.linkWarnings ?? []), ...tensorParallelLinkWarnings(config)]));
  const complete = config.groupFile !== "" && config.pskFile !== "" && config.modelDir !== ""
    && (backend === "ring" || (jacclDevicesFile.trim() !== "" && jacclCoordinator.trim() !== ""));
  const running = state?.process === "joining" || state?.process === "serving";
  const run = state?.lastRun;
  const steps = run?.meanDecodeStepMilliseconds ?? [];
  const layer = state?.layerSharded;
  const answer = tp.answer;
  const tokens = Number.parseInt(maxTokens, 10);

  return (
    <SettingsGroupCard>
      <section className="space-y-3 px-4 py-3" data-testid="tensor-parallel">
        <div>
          <h3 className="text-ui-base font-medium text-foreground">Tensor parallel (two Macs)</h3>
          <p className="mt-1 text-ui-sm text-foreground-subtle">
            Serve one Qwen3 model with every layer split across Macs you paired yourself. Write the group
            file, copy one pairing secret file to each Mac, and run{" "}
            <code className="text-ui-xs">orvlet-engine mlx-tp-serve --rank 1</code> on the other Mac.
            The default is the authenticated ring; JACCL RDMA over Thunderbolt 5 is an explicit choice.
            If a Mac is lost, the request is cancelled with the reason; nothing falls back to this Mac alone.
          </p>
        </div>
        <div className="block space-y-1 text-ui-sm text-foreground sm:max-w-xs">
          <span>Backend</span>
          <Select value={backend} disabled={running} onValueChange={(value) => setBackend(value as TensorParallelBackend)}>
            <SelectTrigger size="lg" className="w-full" data-testid="tensor-parallel-backend" aria-label="Backend">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ring">Ring (authenticated TLS, default)</SelectItem>
              <SelectItem value="jaccl">JACCL (direct Thunderbolt + macOS RDMA)</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <p className="text-ui-sm text-foreground-subtle" data-testid="tensor-parallel-plan">{describeTensorParallelPlan(config)}</p>
        {linkWarnings.length > 0 ? (
          <ul className="list-disc pl-5 text-ui-sm text-warning" data-testid="tensor-parallel-link-warnings">
            {linkWarnings.map((warning) => <li key={warning}>{warning}</li>)}
          </ul>
        ) : null}
        <div className="grid gap-2 sm:grid-cols-3">
          <label className="space-y-1 text-ui-sm text-foreground">
            <span>Group file</span>
            <Input value={groupFile} onChange={(event) => setGroupFile(event.target.value)} disabled={running}
              placeholder="/path/to/group.json" data-testid="tensor-parallel-group-file" />
          </label>
          <label className="space-y-1 text-ui-sm text-foreground">
            <span>Pairing secret file</span>
            <Input value={pskFile} onChange={(event) => setPskFile(event.target.value)} disabled={running}
              placeholder="/path/to/tp.psk (mode 0600)" data-testid="tensor-parallel-psk-file" />
          </label>
          <label className="space-y-1 text-ui-sm text-foreground">
            <span>Model folder</span>
            <Input value={modelDir} onChange={(event) => setModelDir(event.target.value)} disabled={running}
              placeholder="/path/to/Qwen3 model" data-testid="tensor-parallel-model-dir" />
          </label>
        </div>
        {backend === "jaccl" ? (
          <div className="grid gap-2 sm:grid-cols-2" data-testid="tensor-parallel-jaccl">
            <label className="space-y-1 text-ui-sm text-foreground">
              <span>JACCL devices file</span>
              <Input value={jacclDevicesFile} onChange={(event) => setJacclDevicesFile(event.target.value)} disabled={running}
                placeholder="/path/to/devices.json" data-testid="tensor-parallel-jaccl-devices" />
            </label>
            <label className="space-y-1 text-ui-sm text-foreground">
              <span>JACCL coordinator</span>
              <Input value={jacclCoordinator} onChange={(event) => setJacclCoordinator(event.target.value)} disabled={running}
                placeholder="192.168.1.10:50000" data-testid="tensor-parallel-jaccl-coordinator" />
            </label>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-4">
          <label className="flex items-center gap-2 text-ui-sm text-foreground">
            <Checkbox checked={profile} onCheckedChange={(value) => setProfile(value === true)} disabled={running}
              data-testid="tensor-parallel-profile" aria-label="Measure communication" />
            <span>Measure communication</span>
          </label>
          <label className="flex items-center gap-2 text-ui-sm text-foreground">
            <Checkbox checked={reference} onCheckedChange={(value) => setReference(value === true)} disabled={running}
              data-testid="tensor-parallel-reference" aria-label="Single-process baseline" />
            <span>Single-process baseline (loads the whole model on this Mac too)</span>
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {running ? (
            <Button type="button" size="sm" variant="outline" disabled={tp.busy !== null && tp.busy !== "prompt"}
              onClick={() => void tp.stop()} data-testid="tensor-parallel-stop">
              Stop
            </Button>
          ) : (
            <Button type="button" size="sm" disabled={!complete || tp.busy !== null || state?.process === "unavailable"
              || state?.baseline.state === "running"} onClick={() => void tp.start(config)} data-testid="tensor-parallel-start">
              {tp.busy === "start" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
              Start serving
            </Button>
          )}
          <Button type="button" size="sm" variant="outline" disabled={!complete || running || tp.busy !== null
            || backend !== "ring" || state?.baseline.state === "running"} onClick={() => void tp.runBaseline(config)} data-testid="tensor-parallel-baseline">
            {state?.baseline.state === "running" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
            Run layer-sharded baseline
          </Button>
        </div>
        <p className="text-ui-sm text-foreground-subtle" data-testid="tensor-parallel-state" role="status">
          {stateText(state)}
        </p>
        {tp.error ? <p className="text-ui-sm text-destructive" role="alert" data-testid="tensor-parallel-error">{tp.error}</p> : null}

        {state?.process === "serving" ? (
          <div className="space-y-2">
            <Textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={2}
              aria-label="Prompt" data-testid="tensor-parallel-prompt" />
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 text-ui-sm text-foreground">
                <span>Max tokens</span>
                <Input className="w-24" value={maxTokens} onChange={(event) => setMaxTokens(event.target.value)}
                  inputMode="numeric" data-testid="tensor-parallel-max-tokens" />
              </label>
              <Button type="button" size="sm" disabled={tp.busy !== null || prompt.trim() === "" || !(tokens >= 1 && tokens <= 4096)}
                onClick={() => void tp.sendPrompt(prompt, tokens)} data-testid="tensor-parallel-send">
                {tp.busy === "prompt" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
                Try a prompt
              </Button>
            </div>
          </div>
        ) : null}
        {answer ? (
          answer.ok ? (
            <p className="whitespace-pre-wrap text-ui-sm text-foreground" data-testid="tensor-parallel-answer">{answer.text}</p>
          ) : (
            <p className="text-ui-sm text-destructive" role="alert" data-testid="tensor-parallel-answer-error">
              {answer.cancelled ? "Request cancelled: " : "Request failed: "}
              {describeTensorParallelFailure(answer.failure)}
            </p>
          )
        ) : null}

        <table className="w-full text-left text-ui-sm" data-testid="tensor-parallel-comparison">
          <thead className="text-foreground-subtle">
            <tr><th className="py-1 font-normal">Run</th><th className="font-normal">Decode</th><th className="font-normal">First token</th>
              <th className="font-normal">Mean step</th></tr>
          </thead>
          <tbody className="text-foreground">
            <tr data-testid="tensor-parallel-row-tp">
              <td className="py-1">Tensor parallel (last request)</td>
              <td data-testid="tensor-parallel-tp-rate">{rate(run?.decodeTokensPerSecond)}</td>
              <td>{seconds(run?.timeToFirstTokenSeconds)}</td>
              <td data-testid="tensor-parallel-tp-step">
                {run ? (run.profileCommunication && steps.length >= 4
                  ? `${ms(steps[0])} (compute ${ms(steps[1])}, collective ${ms(steps[2])}, ${Math.round(steps[3] ?? 0)} collectives)`
                  : `${ms(steps[0])} (turn on Measure communication for the split)`) : "—"}
              </td>
            </tr>
            <tr data-testid="tensor-parallel-row-single">
              <td className="py-1">Single process (same tokens)</td>
              <td data-testid="tensor-parallel-single-rate">{rate(state?.singleProcess?.decodeTokensPerSecond)}</td>
              <td>{seconds(state?.singleProcess?.prefillSeconds)}</td>
              <td>{state?.singleProcess ? `${state.singleProcess.tokensMatched}/${state.singleProcess.tokensCompared} tokens identical` : "—"}</td>
            </tr>
            <tr data-testid="tensor-parallel-row-layer">
              <td className="py-1">Layer-sharded ({layer?.placementSource === "row1197-planner" ? "planner placement" : "layer ring"})</td>
              <td data-testid="tensor-parallel-layer-rate">{rate(layer?.decodeTokensPerSecond)}</td>
              <td>{seconds(layer?.timeToFirstTokenSeconds)}</td>
              <td>{layer ? ms((layer.meanDecodeStepMilliseconds ?? []).reduce((sum, value) => sum + value, 0)) : "—"}</td>
            </tr>
          </tbody>
        </table>
        {state?.baseline.state === "failed" && state.baseline.failure ? (
          <p className="text-ui-sm text-destructive" data-testid="tensor-parallel-baseline-error">
            Baseline failed. {describeTensorParallelFailure(state.baseline.failure)}
          </p>
        ) : null}
        {run ? (
          <ul className="space-y-1 text-ui-sm text-foreground-subtle" data-testid="tensor-parallel-ranks">
            {run.ranks.map((rank) => (
              <li key={rank.rank} data-testid={`tensor-parallel-rank-${rank.rank}`}>
                Rank {rank.rank}: heads {rank.heads[0]}–{rank.heads[1]}, intermediate {rank.intermediate[0]}–{rank.intermediate[1]},
                holds {formatBytes(rank.heldWeightBytes)} of weights, peak memory {formatBytes(rank.peakMemoryBytes)}
                {rank.holdsEmbeddingAndHead ? " (with embedding and head)" : ""}.
              </li>
            ))}
            <li>{run.ranksAgreeOnHiddenStates ? "Every rank held the same hidden state at every step." : "The ranks disagreed; the answer was not returned."}</li>
          </ul>
        ) : null}
        {layer ? (
          <ul className="space-y-1 text-ui-sm text-foreground-subtle" data-testid="tensor-parallel-layer-ranks">
            {layer.ranks.map((rank) => (
              <li key={rank.rank}>
                Layer-sharded rank {rank.rank}: layers {rank.firstLayer}–{rank.endLayerExclusive - 1}, holds {formatBytes(rank.loadedWeightBytes)},
                peak memory {formatBytes(rank.peakMemoryBytes)}.
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </SettingsGroupCard>
  );
}
