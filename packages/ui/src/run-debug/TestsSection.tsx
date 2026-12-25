// The Tests section of the Run and Debug pane (specs/test-explorer.md). Every status shown comes from
// the Local Host's real test runs; this view only renders snapshots and sends commands.
import { useEffect, useState, type ReactNode } from "react";
import {
  BugIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  CircleIcon,
  CircleSlashIcon,
  FileCode2Icon,
  LoaderIcon,
  LocateFixedIcon,
  PlayIcon,
  RefreshCwIcon,
  SquareIcon,
  XCircleIcon,
} from "lucide-react";
import type { ITestExplorerService } from "@orvlet/services";
import type { DebugWorkspace, TestExplorerItem, TestExplorerSnapshot, TestItemStatus } from "@orvlet/shared/debug-workbench";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { formatDuration, relativeToWorkspace, testTreeRows } from "./runDebugFormat.js";

interface TestsSectionProps {
  service: ITestExplorerService;
  workspace: DebugWorkspace;
  snapshot: TestExplorerSnapshot | null;
  onOpenFile(path: string, line: number): void;
  /** Shows the Debug section after "Debug test" started a session. */
  onDebugStarted(): void;
  /** The folder is trusted: tests may run. */
  canRun: boolean;
}

const STATUS_LABEL: Record<TestItemStatus, string> = {
  idle: "Not run",
  queued: "Queued",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  skipped: "Skipped",
  todo: "To do",
};

function StatusIcon({ status }: { status: TestItemStatus }) {
  const label = STATUS_LABEL[status];
  const common = "size-3.5 shrink-0";
  let icon: ReactNode;
  if (status === "passed") icon = <CheckCircle2Icon className={cn(common, "text-success")} />;
  else if (status === "failed") icon = <XCircleIcon className={cn(common, "text-destructive")} />;
  else if (status === "running") icon = <LoaderIcon className={cn(common, "animate-spin text-foreground-subtle")} />;
  else if (status === "queued") icon = <CircleDashedIcon className={cn(common, "text-foreground-subtle")} />;
  else if (status === "skipped" || status === "todo") icon = <CircleSlashIcon className={cn(common, "text-foreground-subtlest")} />;
  else icon = <CircleIcon className={cn(common, "text-foreground-subtlest")} />;
  return (
    <span role="img" aria-label={label} title={label} className="inline-flex" data-status={status}>
      {icon}
    </span>
  );
}

function CoverageBar({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-center gap-2 text-ui-sm">
      <span className="w-16 shrink-0 text-foreground-subtle">{label}</span>
      <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-surface" aria-hidden>
        <div className="h-full rounded-full bg-success" style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
      </div>
      <span className="w-12 shrink-0 text-right font-mono text-foreground">{value.toFixed(1)}%</span>
    </div>
  );
}

export function TestsSection({ service, workspace, snapshot, onOpenFile, onDebugStarted, canRun }: TestsSectionProps) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [openFailure, setOpenFailure] = useState<string | null>(null);
  const [coverage, setCoverage] = useState(false);
  const [filter, setFilter] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [showOutput, setShowOutput] = useState(false);
  const [scaffoldPath, setScaffoldPath] = useState("");
  const [scaffoldNote, setScaffoldNote] = useState<string | null>(null);
  const discovery = snapshot?.discovery;
  const run = snapshot?.run ?? null;
  const running = run?.state === "running";
  const blocked = running || !canRun;

  // Scan once when the section first sees this workspace.
  useEffect(() => {
    if (discovery !== "idle") return;
    service.discover({ workspace }).catch((error: unknown) => setMessage(getErrorMessage(error)));
  }, [discovery, service, workspace]);

  const act = (action: () => Promise<unknown>) => {
    setMessage(null);
    action().catch((error: unknown) => setMessage(getErrorMessage(error)));
  };

  const runItems = (itemIds?: string[], files?: string[]) =>
    act(() => service.run({ workspace, ...(itemIds ? { itemIds } : {}), ...(files ? { files } : {}), coverage }));

  const toggleSelected = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const toggleCollapsed = (id: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const files = snapshot?.files ?? [];
  const knownIds = new Set(files.flatMap((file) => file.items.map((item) => item.id)));
  const selectedIds = [...selected].filter((id) => knownIds.has(id));

  const rowActions = (item: TestExplorerItem) => (
    <span className="ml-auto flex shrink-0 items-center opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
      <Button type="button" size="icon-xs" variant="ghost" aria-label={`Run ${item.label}`} title="Run" disabled={blocked} onClick={() => runItems([item.id])}>
        <PlayIcon />
      </Button>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={`Debug ${item.label}`}
        title="Debug"
        disabled={blocked}
        onClick={() =>
          act(async () => {
            await service.debug({ workspace, itemId: item.id });
            onDebugStarted();
          })
        }
      >
        <BugIcon />
      </Button>
      <Button type="button" size="icon-xs" variant="ghost" aria-label={`Go to ${item.label}`} title="Go to test" onClick={() => onOpenFile(item.path, item.line)}>
        <LocateFixedIcon />
      </Button>
    </span>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="run-debug-tests">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-3 py-2">
        <Button type="button" size="sm" disabled={blocked || !snapshot?.runner.available || files.length === 0} onClick={() => runItems()} data-testid="tests-run-all">
          <PlayIcon />
          Run all
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={blocked || selectedIds.length === 0} onClick={() => runItems(selectedIds)} data-testid="tests-run-selected">
          Run selected{selectedIds.length > 0 ? ` (${selectedIds.length})` : ""}
        </Button>
        {running && run ? (
          <Button type="button" size="sm" variant="outline" onClick={() => act(() => service.cancel({ workspace, runId: run.id }))} data-testid="tests-cancel">
            <SquareIcon />
            Cancel
          </Button>
        ) : null}
        <label className="ml-1 flex items-center gap-1.5 text-ui-sm text-foreground">
          <Checkbox checked={coverage} onCheckedChange={(value) => setCoverage(value === true)} aria-label="Measure coverage" />
          Coverage
        </label>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="ml-auto"
          aria-label="Find tests again"
          title="Find tests again"
          disabled={discovery === "scanning" || running}
          onClick={() => act(() => service.discover({ workspace }))}
          data-testid="tests-refresh"
        >
          <RefreshCwIcon className={cn(discovery === "scanning" && "animate-spin")} />
        </Button>
      </div>

      <div className="shrink-0 space-y-1 px-3 py-2 text-ui-sm">
        <p className="text-foreground-subtle" data-testid="tests-runner">
          {snapshot ? snapshot.runner.description : "Loading…"}
          {discovery === "scanning" ? " · Looking for tests…" : files.length > 0 ? ` · ${files.length} test file${files.length === 1 ? "" : "s"}` : ""}
        </p>
        {snapshot?.discoveryMessage ? <p className="text-foreground-subtle">{snapshot.discoveryMessage}</p> : null}
        {run ? (
          <div className="space-y-1" data-testid="tests-summary">
            <p className={cn("text-foreground", run.state === "failed" || run.state === "error" ? "text-destructive" : undefined)}>
              {run.state === "running" ? "Running…" : run.state === "passed" ? "All selected tests passed" : run.state === "failed" ? "Some tests failed" : run.state === "cancelled" ? "Cancelled" : "The run could not complete"}
              {` · ${run.passed} passed, ${run.failed} failed, ${run.skipped} skipped`}
              {run.endedAt ? ` · ${formatDuration(run.endedAt - run.startedAt)}` : ""}
            </p>
            {run.message ? <p className="text-foreground-subtle">{run.message}</p> : null}
            {run.coverage ? (
              <div className="space-y-0.5 pt-1" data-testid="tests-coverage">
                <CoverageBar label="Lines" value={run.coverage.linesPct} />
                <CoverageBar label="Branches" value={run.coverage.branchesPct} />
                <CoverageBar label="Functions" value={run.coverage.functionsPct} />
              </div>
            ) : null}
            <button type="button" className="text-foreground-subtle underline-offset-2 hover:underline" onClick={() => setShowOutput((value) => !value)}>
              {showOutput ? "Hide output" : "Show output"}
            </button>
            {showOutput ? (
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-2 font-mono text-ui-sm text-foreground" data-testid="tests-output">
                {`$ ${run.command}\n${run.output}`}
              </pre>
            ) : null}
          </div>
        ) : null}
        {message ? (
          <p className="text-destructive" role="alert">
            {message}
          </p>
        ) : null}
        <form
          className="flex items-center gap-1"
          aria-label="Scaffold tests for a file"
          onSubmit={(event) => {
            event.preventDefault();
            const path = scaffoldPath.trim();
            if (!path) return;
            setScaffoldNote(null);
            act(async () => {
              const result = await service.scaffold({ workspace, path });
              setScaffoldNote(
                result.added.length === 0
                  ? "All exported functions already have tests."
                  : `${result.created ? "Created" : "Extended"} ${relativeToWorkspace(result.testPath, workspace.workspacePath)} for ${result.added.join(", ")}.`,
              );
              if (result.added.length > 0) onOpenFile(result.testPath, 1);
            });
          }}
        >
          <Input
            size="xs"
            placeholder="Scaffold tests for a source file (src/cart.ts)"
            aria-label="Source file to scaffold tests for"
            value={scaffoldPath}
            onChange={(event) => setScaffoldPath(event.target.value)}
            data-testid="tests-scaffold-path"
          />
          <Button type="submit" size="xs" variant="outline" data-testid="tests-scaffold">
            Scaffold
          </Button>
        </form>
        {scaffoldNote ? (
          <p className="text-foreground-subtle" role="status" data-testid="tests-scaffold-note">
            {scaffoldNote}
          </p>
        ) : null}
        {files.length > 0 ? <Input size="xs" placeholder="Filter tests" aria-label="Filter tests" value={filter} onChange={(event) => setFilter(event.target.value)} /> : null}
      </div>

      <div role="tree" aria-label="Tests" className="min-h-0 flex-1 overflow-auto pb-2" data-testid="tests-tree">
        {files.map((file) => {
          const fileKey = `file:${file.path}`;
          const rows = testTreeRows(file.items, collapsed, filter);
          if (filter.trim() && rows.length === 0) return null;
          return (
            <div key={file.path} role="group">
              <div className="group flex min-w-0 items-center gap-1.5 px-2 py-0.5 text-ui-sm hover:bg-surface" role="treeitem" aria-expanded={!collapsed.has(fileKey)}>
                <button type="button" className="text-foreground-subtle" aria-label={collapsed.has(fileKey) ? "Expand" : "Collapse"} onClick={() => toggleCollapsed(fileKey)}>
                  {collapsed.has(fileKey) ? <ChevronRightIcon className="size-3.5" /> : <ChevronDownIcon className="size-3.5" />}
                </button>
                <StatusIcon status={file.status} />
                <FileCode2Icon className="size-3.5 shrink-0 text-foreground-subtle" />
                <span className="min-w-0 truncate font-mono text-foreground" title={file.path}>
                  {relativeToWorkspace(file.path, workspace.workspacePath)}
                </span>
                <span className="ml-auto flex shrink-0 items-center opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
                  <Button type="button" size="icon-xs" variant="ghost" aria-label="Run this file" title="Run file" disabled={blocked} onClick={() => runItems(undefined, [file.path])}>
                    <PlayIcon />
                  </Button>
                </span>
              </div>
              {collapsed.has(fileKey)
                ? null
                : rows.map(({ item, depth, hasChildren }) => (
                    <div key={item.id}>
                      <div
                        role="treeitem"
                        aria-selected={selected.has(item.id)}
                        className="group flex min-w-0 items-center gap-1.5 py-0.5 pr-2 text-ui-sm hover:bg-surface"
                        style={{ paddingLeft: `${24 + depth * 14}px` }}
                        data-testid="tests-item"
                        data-status={item.status}
                      >
                        {hasChildren ? (
                          <button type="button" className="text-foreground-subtle" aria-label={collapsed.has(item.id) ? "Expand" : "Collapse"} onClick={() => toggleCollapsed(item.id)}>
                            {collapsed.has(item.id) ? <ChevronRightIcon className="size-3.5" /> : <ChevronDownIcon className="size-3.5" />}
                          </button>
                        ) : (
                          <span className="w-3.5 shrink-0" />
                        )}
                        <Checkbox checked={selected.has(item.id)} onCheckedChange={() => toggleSelected(item.id)} aria-label={`Select ${item.label}`} className="size-3.5" />
                        <StatusIcon status={item.status} />
                        <button
                          type="button"
                          className={cn("min-w-0 truncate text-left text-foreground", item.failure && "hover:underline")}
                          title={item.namePath.join(" › ")}
                          onClick={() => (item.failure ? setOpenFailure((current) => (current === item.id ? null : item.id)) : onOpenFile(item.path, item.line))}
                        >
                          {item.label}
                        </button>
                        {item.durationMs !== undefined ? <span className="shrink-0 font-mono text-foreground-subtlest">{formatDuration(item.durationMs)}</span> : null}
                        {rowActions(item)}
                      </div>
                      {item.failure && openFailure === item.id ? (
                        <div className="mx-3 my-1 space-y-1 rounded-md border border-border bg-card p-2 text-ui-sm" style={{ marginLeft: `${36 + depth * 14}px` }} data-testid="tests-failure">
                          <p className="whitespace-pre-wrap break-words text-destructive">{item.failure.message}</p>
                          {item.failure.expected !== undefined || item.failure.actual !== undefined ? (
                            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 font-mono">
                              <dt className="text-foreground-subtle">Expected</dt>
                              <dd className="whitespace-pre-wrap break-words text-foreground">{item.failure.expected ?? "—"}</dd>
                              <dt className="text-foreground-subtle">Actual</dt>
                              <dd className="whitespace-pre-wrap break-words text-foreground">{item.failure.actual ?? "—"}</dd>
                            </dl>
                          ) : null}
                          {item.failure.stack ? (
                            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-foreground-subtle">{item.failure.stack}</pre>
                          ) : null}
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => onOpenFile(item.failure?.location?.path ?? item.path, item.failure?.location?.line ?? item.line)}
                            data-testid="tests-go-to-failure"
                          >
                            <LocateFixedIcon />
                            Go to failure
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
