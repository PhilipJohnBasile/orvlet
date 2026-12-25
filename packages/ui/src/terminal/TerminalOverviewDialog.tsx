/**
 * Overview of every terminal of this window and explicit multi-terminal dispatch
 * (specs/terminal-workbench.md, "Overview and dispatch"). Nothing is sent without the
 * confirmation that lists every target and the exact command.
 */
import { useMemo, useState } from "react";
import {
  confirmMultiDispatchPlan,
  createMultiDispatchPlan,
  executeMultiDispatchPlan,
  filterTerminalSessions,
  type MultiDispatchPlan,
  type MultiDispatchResult,
  type TerminalSessionOverview,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { formatDuration } from "@/terminal/terminalWorkbenchActions.js";
import {
  readScreenTail,
  sendTextToTerminal,
  useTerminalInstances,
  type TerminalInstanceEntry,
} from "@/terminal/terminalInstanceRegistry.js";

function leaf(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

function overviewOf(entry: TerminalInstanceEntry): TerminalSessionOverview & { entry: TerminalInstanceEntry; statusText: string } {
  const blocks = entry.tracker.blocks();
  const last = blocks[blocks.length - 1];
  const running = last?.status === "running";
  const statusText = !last
    ? "idle"
    : running
      ? `running ${last.command} for ${formatDuration(last.startedAt, undefined)}`
      : `idle · last exit ${last.exitCode ?? "?"}`;
  return {
    id: entry.sessionId,
    nickname: entry.label,
    cwd: last?.cwd ?? entry.cwd,
    status: running ? "running" : "idle",
    ...(last ? { lastCommand: last.command } : {}),
    lastActivityAt: new Date(last?.endedAt ?? last?.startedAt ?? entry.createdAt).toISOString(),
    previewLines: readScreenTail(entry, 5),
    entry,
    statusText,
  };
}

export function TerminalOverviewDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const entries = useTerminalInstances();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [command, setCommand] = useState("");
  const [plan, setPlan] = useState<MultiDispatchPlan | null>(null);
  const [receipt, setReceipt] = useState<MultiDispatchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const overviews = useMemo(() => {
    void tick;
    return open ? entries.map(overviewOf) : [];
  }, [entries, open, tick]);
  const visible = filterTerminalSessions(overviews, query) as typeof overviews;
  const byId = new Map(overviews.map((overview) => [overview.id, overview]));
  const targets = [...selected].map((id) => byId.get(id)).filter((overview): overview is NonNullable<typeof overview> => Boolean(overview));

  const toggle = (id: string, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });

  const prepare = () => {
    setError(null);
    setReceipt(null);
    try {
      setPlan(createMultiDispatchPlan(command, targets.map((target) => target.id)));
    } catch (planError) {
      setError(planError instanceof Error ? planError.message : String(planError));
    }
  };

  const send = async () => {
    if (!plan) return;
    const result = await executeMultiDispatchPlan(confirmMultiDispatchPlan(plan), async (sessionId, text) => {
      const target = byId.get(sessionId)?.entry;
      if (!target) throw new Error("This terminal has closed.");
      const outcome = sendTextToTerminal(target, text, { run: true });
      if (!outcome.ok) throw new Error(outcome.message);
    });
    setPlan(null);
    setReceipt(result);
    setTick((value) => value + 1);
  };

  const runningTargets = plan ? plan.targetSessionIds.filter((id) => byId.get(id)?.status === "running").length : 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl" data-testid="terminal-overview">
        <DialogHeader>
          <DialogTitle>Terminal overview</DialogTitle>
          <DialogDescription>Every terminal in this window. Select terminals to send them one command.</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2">
          <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Filter by name, folder, status or command" aria-label="Filter terminals" className="flex-1" />
          <Button type="button" size="sm" variant="outline" onClick={() => setSelected(new Set(visible.map((overview) => overview.id)))}>
            Select all
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
            Clear
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setTick((value) => value + 1)}>
            Refresh
          </Button>
        </div>
        <ul className="flex max-h-[45vh] flex-col gap-1.5 overflow-auto">
          {visible.length === 0 ? <li className="text-ui-sm text-foreground-subtle">No open terminals.</li> : null}
          {visible.map((overview) => (
            <li key={overview.id} className="flex items-start gap-2 rounded-md border border-border px-2 py-1.5" data-testid="terminal-overview-row">
              <Checkbox
                className="mt-1"
                checked={selected.has(overview.id)}
                onCheckedChange={(checked) => toggle(overview.id, checked === true)}
                aria-label={`Select ${overview.nickname}`}
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span className="text-ui-base font-medium text-foreground">{overview.nickname}</span>
                  <span className="truncate text-ui-xs text-foreground-subtle">
                    {leaf(overview.entry.workspaceKey)} · {overview.cwd} · {overview.entry.shell ?? "shell"}
                  </span>
                </div>
                <div className="text-ui-sm text-foreground-subtle">{overview.statusText}</div>
                {overview.lastCommand ? <code className="block truncate font-mono text-ui-sm text-foreground">$ {overview.lastCommand}</code> : null}
                {overview.previewLines.length > 0 ? (
                  <pre className="mt-1 max-h-20 overflow-hidden whitespace-pre-wrap break-all rounded-sm bg-card px-1.5 py-1 font-mono text-ui-xs text-foreground-subtle">
                    {overview.previewLines.join("\n")}
                  </pre>
                ) : null}
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  onOpenChange(false);
                  overview.entry.focus();
                }}
              >
                Show
              </Button>
            </li>
          ))}
        </ul>
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            prepare();
          }}
        >
          <Input value={command} onChange={(event) => setCommand(event.target.value)} placeholder="Command to send" aria-label="Command to send" className="flex-1 font-mono" />
          <Button type="submit" disabled={!command.trim() || targets.length === 0}>
            Send to {targets.length} {targets.length === 1 ? "terminal" : "terminals"}…
          </Button>
        </form>
        {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
        {plan ? (
          <div className="flex flex-col gap-1.5 rounded-md border border-warning px-2 py-2" role="alertdialog" aria-label="Confirm sending" data-testid="terminal-dispatch-confirm">
            <p className="text-ui-base text-foreground">Send this command to {plan.targetSessionIds.length} terminals and press Return in each?</p>
            <code className="block whitespace-pre-wrap break-all rounded-sm bg-card px-1.5 py-1 font-mono text-ui-sm text-foreground">{plan.command}</code>
            <ul className="text-ui-sm text-foreground-subtle">
              {plan.targetSessionIds.map((id) => (
                <li key={id}>
                  {byId.get(id)?.nickname ?? id} · {byId.get(id)?.cwd}
                </li>
              ))}
            </ul>
            {runningTargets > 0 ? (
              <p className="text-ui-sm text-warning">
                {runningTargets} {runningTargets === 1 ? "terminal is" : "terminals are"} running a program; the text goes to that program.
              </p>
            ) : null}
            <div className="flex gap-2">
              <Button type="button" onClick={() => void send()}>
                Send
              </Button>
              <Button type="button" variant="ghost" onClick={() => setPlan(null)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
        {receipt ? (
          <ul className="text-ui-sm" data-testid="terminal-dispatch-receipt">
            {receipt.results.map((result) => (
              <li key={result.sessionId} className={result.success ? "text-foreground" : "text-destructive"}>
                {byId.get(result.sessionId)?.nickname ?? result.sessionId}: {result.success ? "sent" : `failed (${result.error})`}
              </li>
            ))}
          </ul>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
