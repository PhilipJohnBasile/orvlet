// Settings → Memory → Graph (specs/graph-memory.md, rows 2958 and 2970): the project's typed graph with the provenance
// of every fact, the deterministic workspace ingestion, the model write path that stays unverified, and the graph
// memory benchmarks. Read and run through the Local Host; nothing leaves this Mac.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { GraphMemoryBenchmarkReport, IGraphMemoryService, RecordedFactKind } from "@orvlet/services";
import type { GraphView } from "@orvlet/shared/graph-memory-ingest";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export interface GraphMemoryProject {
  workspacePath: string;
  workspaceIdentity?: string;
  label: string;
}

const FACT_KINDS: readonly RecordedFactKind[] = ["Claim", "Decision", "Memory"];

function formatTime(value: string): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : value;
}

export function GraphMemoryPanel({ service, project }: { service?: IGraphMemoryService | null; project: GraphMemoryProject | null }) {
  const [view, setView] = useState<GraphView | null>(null);
  const [busy, setBusy] = useState(false);
  const [factLabel, setFactLabel] = useState("");
  const [factKind, setFactKind] = useState<RecordedFactKind>("Claim");
  const [repo, setRepo] = useState("cli/cli");
  const [pr, setPr] = useState("14840");
  const [benchmarks, setBenchmarks] = useState<GraphMemoryBenchmarkReport | null>(null);

  const target = useMemo(
    () => (project ? { workspacePath: project.workspacePath, ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}) } : null),
    [project?.workspacePath, project?.workspaceIdentity],
  );

  const refresh = useCallback(async () => {
    if (!service || !target) return;
    try {
      setView(await service.getGraph(target));
    } catch (error) {
      logger.warn("[graph-memory] read failed", error);
    }
  }, [service, target]);

  useEffect(() => {
    void refresh();
    void service?.lastBenchmarks().then(setBenchmarks).catch((error: unknown) => logger.warn("[graph-memory] benchmark history failed", error));
  }, [refresh, service]);

  if (!service) return null;
  if (!project) {
    return (
      <SettingsSubsection title="Graph memory" description="The typed project graph with provenance on every fact. Open a local project to ingest and inspect it.">
        <div className="px-4 py-3 text-ui-base text-foreground-subtle" data-testid="graph-memory-panel">
          Open a local project to use graph memory.
        </div>
      </SettingsSubsection>
    );
  }

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
      logger.warn("[graph-memory] action failed", error);
    } finally {
      setBusy(false);
    }
  };

  const ingest = () => run(async () => {
    const result = await service.ingestWorkspace({ ...target!, label: project.label });
    setView(result.view);
    toast(`Ingested ${result.summary.fileCount} files, ${result.summary.symbolCount} symbols and ${result.summary.taskCount} tasks.`);
  });

  const addFact = () => run(async () => {
    if (!factLabel.trim()) return;
    const result = await service.recordFact({ target: target!, kind: factKind, label: factLabel.trim() });
    setView(result.view);
    setFactLabel("");
    toast(`Recorded ${factKind.toLowerCase()} as a model write; it stays unverified.`);
  });

  const forget = (id: string) => run(async () => {
    const result = await service.forgetFact({ target: target!, id });
    setView(result.view);
  });

  const runBenchmarks = () => run(async () => {
    const number = Number(pr);
    const report = await service.runBenchmarks({
      ...(repo.trim() ? { repo: repo.trim() } : {}),
      ...(Number.isInteger(number) && number > 0 ? { pr: number } : {}),
    });
    setBenchmarks(report);
    toast(report.passed ? "All graph memory suites passed." : "A graph memory suite failed; see the results.");
  });

  return (
    <SettingsSubsection
      title="Graph memory"
      description="Typed project facts (project, repository, branch, commit, files, symbols, tasks) with the source, source revision, observed time, confidence and verification of each. Workspace ingestion is deterministic and verified; a fact written by a model can never verify itself. The benchmarks are Orvlet's graph-memory suites."
    >
      <div className="space-y-4 px-4 py-3" data-testid="graph-memory-panel">
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void ingest()} data-testid="graph-memory-ingest">
            Ingest workspace
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void refresh()} data-testid="graph-memory-refresh">
            Refresh
          </Button>
          <span className="text-ui-sm text-foreground-subtle" data-testid="graph-memory-summary">
            {view ? `${view.counts.nodes} nodes, ${view.counts.edges} edges, ${view.counts.verified} verified, ${view.counts.unverified} unverified` : "Not ingested yet."}
          </span>
        </div>

        {view ? (
          <>
            <div className="max-h-80 overflow-auto rounded-lg border border-border" data-testid="graph-memory-nodes">
              <table className="w-full text-left text-ui-sm">
                <thead className="sticky top-0 bg-background-subtle">
                  <tr>
                    <th className="px-2 py-1 font-medium">Kind</th>
                    <th className="px-2 py-1 font-medium">Label</th>
                    <th className="px-2 py-1 font-medium">Source</th>
                    <th className="px-2 py-1 font-medium">Revision</th>
                    <th className="px-2 py-1 font-medium">Observed</th>
                    <th className="px-2 py-1 font-medium">Confidence</th>
                    <th className="px-2 py-1 font-medium">Verified</th>
                    <th className="px-2 py-1" />
                  </tr>
                </thead>
                <tbody>
                  {view.nodes.map((node) => (
                    <tr
                      key={node.id}
                      data-testid="graph-memory-node"
                      data-kind={node.kind}
                      data-verified={String(node.verified)}
                      data-writer={node.writer}
                      className="border-t border-border"
                    >
                      <td className="px-2 py-1">{node.kind}</td>
                      <td className="px-2 py-1">{node.label}</td>
                      <td className="px-2 py-1 font-mono text-ui-xs">{node.source ?? "—"}</td>
                      <td className="px-2 py-1 font-mono text-ui-xs">{node.sourceSha ? node.sourceSha.slice(0, 12) : "—"}</td>
                      <td className="px-2 py-1">{formatTime(node.observedAt)}</td>
                      <td className="px-2 py-1">{node.confidence}</td>
                      <td className="px-2 py-1" data-testid="graph-memory-node-verified">{node.verified ? "Yes" : `No (${node.writer})`}</td>
                      <td className="px-2 py-1 text-right">
                        <Button size="xs" variant="ghost" disabled={busy} onClick={() => void forget(node.id)}>Forget</Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="max-h-48 overflow-auto rounded-lg border border-border" data-testid="graph-memory-edges">
              <table className="w-full text-left text-ui-sm">
                <thead className="sticky top-0 bg-background-subtle">
                  <tr>
                    <th className="px-2 py-1 font-medium">From</th>
                    <th className="px-2 py-1 font-medium">Relation</th>
                    <th className="px-2 py-1 font-medium">To</th>
                    <th className="px-2 py-1 font-medium">Verified</th>
                  </tr>
                </thead>
                <tbody>
                  {view.edges.map((edge) => (
                    <tr key={`${edge.src}\u0000${edge.rel}\u0000${edge.dst}`} data-testid="graph-memory-edge" data-rel={edge.rel} className="border-t border-border">
                      <td className="px-2 py-1 font-mono text-ui-xs">{edge.src}</td>
                      <td className="px-2 py-1">{edge.rel}</td>
                      <td className="px-2 py-1 font-mono text-ui-xs">{edge.dst}</td>
                      <td className="px-2 py-1">{edge.verified ? "Yes" : "No"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}

        <div className="flex flex-wrap items-end gap-2">
          <label className="text-ui-sm">
            <span className="mb-1 block text-foreground-subtle">Record a fact as a model write</span>
            <Input size="lg" className="w-72" value={factLabel} placeholder="e.g. The cache is safe under concurrency" onChange={(event) => setFactLabel(event.target.value)} data-testid="graph-memory-fact-label" />
          </label>
          <Select value={factKind} onValueChange={(nextValue) => setFactKind(nextValue as RecordedFactKind)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Fact kind" data-testid="graph-memory-fact-kind">
<SelectValue />
</SelectTrigger>
<SelectContent>
            {FACT_KINDS.map((kind) => <SelectItem value={kind} key={kind}>{kind}</SelectItem>)}
          </SelectContent>
</Select>
          <Button size="sm" variant="secondary" disabled={busy || !factLabel.trim()} onClick={() => void addFact()} data-testid="graph-memory-fact-add">
            Record fact
          </Button>
        </div>

        <div className="space-y-2 border-t border-border pt-3">
          <div className="text-ui-sm font-medium">Benchmarks (regression, storage scale, context efficiency, soul evaluation, live pull request)</div>
          <div className="flex flex-wrap items-center gap-2">
            <Input size="lg" className="w-48" value={repo} placeholder="OWNER/REPO" onChange={(event) => setRepo(event.target.value)} aria-label="Pull request repository" data-testid="graph-memory-eval-repo" />
            <Input size="lg" className="w-24" value={pr} placeholder="PR" onChange={(event) => setPr(event.target.value)} aria-label="Pull request number" data-testid="graph-memory-eval-pr" />
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void runBenchmarks()} data-testid="graph-memory-run-evals">
              Run benchmarks
            </Button>
          </div>
          {benchmarks ? (
            <div className="space-y-1 text-ui-sm" data-testid="graph-memory-eval-results">
              <div data-testid="graph-memory-eval-summary" data-passed={String(benchmarks.passed)}>
                {benchmarks.passed ? "All run suites passed" : "A suite failed"} · {benchmarks.when} {benchmarks.skipped.length ? `· skipped: ${benchmarks.skipped.join("; ")}` : ""}
              </div>
              {benchmarks.suites.map((suite) => (
                <div key={suite.suite} data-testid="graph-memory-eval-suite" data-suite={suite.suite} data-passed={String(suite.passed)}>
                  {suite.passed ? "PASS" : "FAIL"} {suite.suite} · {Object.entries(suite.numbers).map(([key, value]) => `${key}=${String(value)}`).join(", ")}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </SettingsSubsection>
  );
}
