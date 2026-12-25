/**
 * Train → Small-model pretraining → runner route (row 1564, specs/small-model-pretraining-row1564.md,
 * "Runner route"): the exact files a runner would receive, its identity, the wall-clock limit and what
 * happens to the runner's copy. The quote is always 0 cents; the budget is time.
 */
import type { PretrainingRouteRecord, PretrainingUploadPlan } from "@orvlet/shared/train-and-export";
import { Input } from "@/components/ui/input.js";

export function RunnerUploadPlan(props: {
  plan: PretrainingUploadPlan;
  maxMinutes: string;
  onMaxMinutes: (value: string) => void;
  deleteAfterImport: boolean;
  onDeleteAfterImport: (value: boolean) => void;
  acknowledged: boolean;
  onAcknowledged: (value: boolean) => void;
}) {
  const { plan, maxMinutes, onMaxMinutes, deleteAfterImport, onDeleteAfterImport, acknowledged, onAcknowledged } = props;
  return (
        <div className="space-y-2" data-testid="pretraining-upload-plan">
          <p className="text-ui-xs text-foreground-subtle">
            {plan.providerLabel} (<span className="font-mono">{plan.identity}</span>) would receive exactly {plan.files.length} file{plan.files.length === 1 ? "" : "s"} plus Orvlet's worker program:
          </p>
          <ul className="font-mono text-ui-xs text-foreground-subtle">
            {plan.files.map((file) => (
              <li key={`${file.role}-${file.sha256}`}>
                {file.role}: {file.name} · {file.bytes.toLocaleString()} bytes · {file.sha256.slice(0, 12)}…
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-2">
            <Input aria-label="Wall-clock limit in minutes" value={maxMinutes} onChange={(event) => onMaxMinutes(event.target.value)} className="w-24" inputMode="numeric" data-testid="pretraining-max-minutes" />
            <span className="text-ui-xs text-foreground-subtle">minutes at most</span>
            <label className="flex items-center gap-1.5 text-ui-xs text-foreground-subtle">
              <input type="checkbox" checked={deleteAfterImport} onChange={(event) => onDeleteAfterImport(event.target.checked)} />
              Delete the runner's copy after the verified import
            </label>
            <label className="flex items-center gap-1.5 text-ui-xs text-foreground-subtle">
              <input type="checkbox" checked={acknowledged} onChange={(event) => onAcknowledged(event.target.checked)} data-testid="pretraining-acknowledge" />
              I approve sending these files to {plan.identity} and running there for up to this limit
            </label>
          </div>
        </div>
  );
}

/** What ran where, from the experiment's `route.json` (kind `runner`). */
export function RunnerRouteSummary({ route }: { route: PretrainingRouteRecord }) {
  const runner = route.runner;
  if (!runner) return null;
  return (
    <p className="text-ui-xs text-foreground-subtle" data-testid="pretraining-route">
      Ran on runner {runner.environment} ({runner.identity}), job {runner.remoteId}: {route.uploaded.length} approved file{route.uploaded.length === 1 ? "" : "s"} sent,
      {runner.wallSeconds !== undefined ? ` ${runner.wallSeconds} s of the ${runner.maxMinutes}-minute limit` : ` limit ${runner.maxMinutes} minutes`}
      {runner.remoteRemoved ? "; the runner's copy was removed after the verified import." : "; the runner keeps its copy."}
    </p>
  );
}
