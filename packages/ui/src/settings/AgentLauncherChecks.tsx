/**
 * Settings → Coding agents → Use a local model → Checks (specs/agent-launchers.md, "Check"): Check
 * all installed, Copy as Markdown and the recorded matrix of checks that really ran on this Mac.
 */
import type {
  AgentLauncherCheckRecord,
  AgentLauncherListItem,
  AgentLauncherListResult,
  AgentLauncherProtocol,
} from "@orvlet/shared/agent-launchers";
import { Button } from "@/components/ui/button.js";

/** Targets Check all runs: installed, checkable, able to use the protocol, not missing a Set up. */
export function checkAllTargets(
  targets: readonly AgentLauncherListItem[],
  protocol: AgentLauncherProtocol,
): AgentLauncherListItem[] {
  return targets.filter(
    (target) =>
      target.installed &&
      target.checkable &&
      target.protocols.includes(protocol) &&
      (!target.launchNeedsSetup || Boolean(target.setup)),
  );
}

function checkLabel(check: AgentLauncherCheckRecord): string {
  if (check.result === "passed") return `Passed in ${(check.durationMs / 1000).toFixed(1)} s`;
  if (check.timedOut) return "Timed out";
  return check.exitCode === null ? "Failed" : `Failed (exit code ${check.exitCode})`;
}

export function AgentLauncherChecks({
  list,
  protocol,
  ready,
  busy,
  onCheckAll,
  onCopy,
}: {
  list: AgentLauncherListResult | null;
  protocol: AgentLauncherProtocol;
  ready: boolean;
  busy: string | null;
  onCheckAll: () => void;
  onCopy: () => void;
}) {
  const checkAll = onCheckAll;
  const copyMatrix = onCopy;
  return (
    <>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!ready || busy !== null || checkAllTargets(list?.targets ?? [], protocol).length === 0}
            onClick={() => checkAll()}
            data-testid="agent-launcher-check-all"
          >
            {busy === "check-all" ? "Checking…" : "Check all installed"}
          </Button>
          {list && list.checks.length > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              onClick={() => copyMatrix()}
              data-testid="agent-launcher-copy-matrix"
            >
              Copy as Markdown
            </Button>
          ) : null}
        </div>
        {list && list.checks.length > 0 ? (
          <div className="space-y-1" data-testid="agent-launcher-checks">
            <h4 className="text-ui-base font-medium text-foreground">Checks</h4>
            <table className="w-full text-left text-ui-sm">
              <thead className="text-foreground-subtle">
                <tr>
                  <th className="py-1 pr-2 font-normal">Agent</th>
                  <th className="py-1 pr-2 font-normal">Model</th>
                  <th className="py-1 pr-2 font-normal">Server</th>
                  <th className="py-1 pr-2 font-normal">Result</th>
                  <th className="py-1 font-normal">When</th>
                </tr>
              </thead>
              <tbody>
                {[...list.checks].reverse().map((entry) => (
                  <tr key={`${entry.targetId}:${entry.model}`} title={entry.outputTail ?? ""}>
                    <td className="py-1 pr-2">{list.targets.find((target) => target.id === entry.targetId)?.title ?? entry.targetId}</td>
                    <td className="break-all py-1 pr-2 font-mono">{entry.model}</td>
                    <td className="break-all py-1 pr-2 font-mono">{entry.endpointOrigin}</td>
                    <td className={`py-1 pr-2 ${entry.result === "passed" ? "text-success" : "text-destructive"}`}>{checkLabel(entry)}</td>
                    <td className="py-1">{new Date(entry.at).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
    </>
  );
}
