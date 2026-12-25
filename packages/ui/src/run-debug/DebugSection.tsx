/* oxlint-disable eslint(max-lines) -- One debugger surface: launch/attach, toolbar, call stack, variables, watch, breakpoints and console. */
// The Debug section of the Run and Debug pane (specs/debug-workbench.md, "Interface"). It renders the
// Local Host's snapshot and sends commands; inspection results (scopes, variables, watch values) are
// requested for the stop on screen and dropped when the stop changes.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  ArrowDownToLineIcon,
  ArrowUpFromLineIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RedoIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import type { IDebugWorkbenchService } from "@orvlet/services";
import type { DebugAdapterInfo, DebugAdapterName, DebugControlAction, DebugVariable, DebugWorkbenchSnapshot, DebugWorkspace } from "@orvlet/shared/debug-workbench";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { relativeToWorkspace, splitArguments } from "./runDebugFormat.js";

interface DebugSectionProps {
  service: IDebugWorkbenchService;
  workspace: DebugWorkspace;
  snapshot: DebugWorkbenchSnapshot | null;
  onOpenFile(path: string, line: number): void;
  /** The folder is trusted: starting and attaching are allowed. */
  canRun: boolean;
}

function SectionHeading({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex h-7 items-center gap-1 border-t border-border px-3">
      <h3 className="min-w-0 flex-1 truncate text-ui-sm font-medium text-foreground-subtle">{children}</h3>
      {actions}
    </div>
  );
}

function stateLine(snapshot: DebugWorkbenchSnapshot, workspacePath: string): string {
  const session = snapshot.session;
  if (!session) return "";
  if (session.state === "starting") return "Starting…";
  if (session.state === "running") return "Running";
  if (session.state === "ended") {
    const exit = session.exitCode !== undefined ? ` (exit code ${session.exitCode})` : "";
    return `Ended${exit}${session.endMessage && session.exitCode === undefined ? `: ${session.endMessage}` : ""}`;
  }
  const top = session.frames[0];
  const reason = session.stop?.reason === "breakpoint" ? "on breakpoint" : session.stop?.reason === "step" ? "after step" : session.stop?.reason === "entry" ? "at entry" : session.stop?.reason === "exception" ? "on exception" : "";
  const where = top?.path ? ` at ${relativeToWorkspace(top.path, workspacePath)}:${top.line}` : "";
  return `Paused${reason ? ` ${reason}` : ""}${where}${session.stop?.description ? ` — ${session.stop.description}` : ""}`;
}

function VariableRow({
  variable,
  depth,
  load,
}: {
  variable: DebugVariable;
  depth: number;
  load(reference: number): Promise<DebugVariable[]>;
}) {
  const [open, setOpen] = useState(false);
  const [children, setChildren] = useState<DebugVariable[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const expandable = variable.variablesReference > 0;
  const toggle = () => {
    if (!expandable) return;
    const next = !open;
    setOpen(next);
    if (next && children === null) {
      load(variable.variablesReference).then(setChildren, (reason: unknown) => setError(getErrorMessage(reason)));
    }
  };
  return (
    <>
      <div
        role="treeitem"
        aria-expanded={expandable ? open : undefined}
        className={cn("flex min-w-0 items-baseline gap-1 py-0.5 pr-2 font-mono text-ui-sm", expandable && "cursor-pointer hover:bg-surface")}
        style={{ paddingLeft: `${12 + depth * 12}px` }}
        onClick={toggle}
        data-testid="debug-variable"
      >
        <span className="w-3 shrink-0 text-foreground-subtle">{expandable ? open ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" /> : null}</span>
        <span className="shrink-0 text-foreground">{variable.name}</span>
        <span className="shrink-0 text-foreground-subtle">=</span>
        <span className="min-w-0 truncate text-foreground-subtle" title={variable.type ? `${variable.type}: ${variable.value}` : variable.value}>
          {variable.value}
        </span>
      </div>
      {open && error ? <div className="px-3 py-0.5 text-ui-sm text-destructive" style={{ paddingLeft: `${24 + depth * 12}px` }}>{error}</div> : null}
      {open && children
        ? children.map((child) => <VariableRow key={`${variable.variablesReference}:${child.name}`} variable={child} depth={depth + 1} load={load} />)
        : null}
    </>
  );
}

const WATCH_STORAGE_PREFIX = "orvlet:run-debug:watch:";

function readWatches(key: string): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(WATCH_STORAGE_PREFIX + key) ?? "[]");
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string").slice(0, 50) : [];
  } catch {
    return [];
  }
}

function writeWatches(key: string, watches: readonly string[]): void {
  try {
    window.localStorage.setItem(WATCH_STORAGE_PREFIX + key, JSON.stringify(watches));
  } catch {
    // Watch expressions are a convenience; the pane works without storage.
  }
}

export function DebugSection({ service, workspace, snapshot, onOpenFile, canRun }: DebugSectionProps) {
  const [adapters, setAdapters] = useState<DebugAdapterInfo[] | null>(null);
  const [program, setProgram] = useState("");
  const [args, setArgs] = useState("");
  const [adapter, setAdapter] = useState<"auto" | DebugAdapterName>("auto");
  const [stopOnEntry, setStopOnEntry] = useState(false);
  const [attachAdapter, setAttachAdapter] = useState<DebugAdapterName>("node");
  const [attachTarget, setAttachTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [selectedFrame, setSelectedFrame] = useState<number | null>(null);
  const [scopes, setScopes] = useState<Array<{ name: string; variables: DebugVariable[] | null; error?: string; expensive?: boolean; reference: number }>>([]);
  const workspaceKey = workspace.workspaceIdentity?.trim() || workspace.workspacePath;
  const [watches, setWatches] = useState<string[]>(() => readWatches(workspaceKey));
  const [watchValues, setWatchValues] = useState<Record<string, { value: string; error?: boolean }>>({});
  const [newWatch, setNewWatch] = useState("");
  const [consoleInput, setConsoleInput] = useState("");
  const [consoleResults, setConsoleResults] = useState<Array<{ expression: string; text: string; error: boolean }>>([]);
  const outputRef = useRef<HTMLPreElement | null>(null);
  const [editingCondition, setEditingCondition] = useState<string | null>(null);
  const [conditionDraft, setConditionDraft] = useState("");

  const session = snapshot?.session ?? null;
  const sessionId = session?.id ?? null;
  const stopped = session?.state === "stopped";
  const live = session !== null && session.state !== "ended";
  const frames = useMemo(() => session?.frames ?? [], [session?.frames]);
  const stopKey = stopped ? `${sessionId}:${session?.stop?.reason}:${frames.map((frame) => `${frame.id}@${frame.line}`).join(",")}` : null;

  useEffect(() => {
    let active = true;
    service.listAdapters().then(
      (value) => {
        if (!active) return;
        setAdapters(value);
        if (value.length > 0 && !value.some((entry) => entry.name === attachAdapter)) setAttachAdapter(value[0]!.name);
      },
      (error: unknown) => active && setMessage(`Could not detect debuggers: ${getErrorMessage(error)}`),
    );
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service]);

  useEffect(() => {
    setWatches(readWatches(workspaceKey));
  }, [workspaceKey]);

  // A new stop selects its top frame.
  useEffect(() => {
    setSelectedFrame(stopped ? (frames[0]?.id ?? null) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopKey]);

  const loadVariables = useCallback(
    (reference: number) => (sessionId ? service.variables({ workspace, sessionId, variablesReference: reference }) : Promise.resolve([])),
    [service, sessionId, workspace],
  );

  // Scopes (and the variables of inexpensive scopes) of the selected frame.
  useEffect(() => {
    if (!stopped || !sessionId || selectedFrame === null) {
      setScopes([]);
      return;
    }
    let active = true;
    service
      .scopes({ workspace, sessionId, frameId: selectedFrame })
      .then(async (list) => {
        const loaded = await Promise.all(
          list.map(async (scope) => {
            if (scope.expensive || scope.variablesReference === 0) return { name: scope.name, variables: null, expensive: true, reference: scope.variablesReference };
            try {
              return { name: scope.name, variables: await loadVariables(scope.variablesReference), reference: scope.variablesReference };
            } catch (error) {
              return { name: scope.name, variables: [], error: getErrorMessage(error), reference: scope.variablesReference };
            }
          }),
        );
        if (active) setScopes(loaded);
      })
      .catch((error: unknown) => active && setScopes([{ name: "Variables", variables: [], error: getErrorMessage(error), reference: 0 }]));
    return () => {
      active = false;
    };
  }, [service, workspace, sessionId, stopped, selectedFrame, stopKey, loadVariables]);

  // Watch expressions, evaluated for the selected frame after each stop.
  useEffect(() => {
    if (!stopped || !sessionId || watches.length === 0) {
      setWatchValues({});
      return;
    }
    let active = true;
    void Promise.all(
      watches.map(async (expression) => {
        try {
          const result = await service.evaluate({ workspace, sessionId, expression, context: "watch", ...(selectedFrame !== null ? { frameId: selectedFrame } : {}) });
          return [expression, { value: result.result }] as const;
        } catch (error) {
          return [expression, { value: getErrorMessage(error), error: true }] as const;
        }
      }),
    ).then((entries) => active && setWatchValues(Object.fromEntries(entries)));
    return () => {
      active = false;
    };
  }, [service, workspace, sessionId, stopped, selectedFrame, stopKey, watches]);

  useEffect(() => {
    const element = outputRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [session?.output, consoleResults]);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (error) {
      setMessage(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const launch = (event: FormEvent) => {
    event.preventDefault();
    if (!program.trim()) {
      setMessage("Enter the program to debug, relative to the workspace.");
      return;
    }
    setConsoleResults([]);
    void run(() =>
      service.launch({
        workspace,
        program: program.trim(),
        args: splitArguments(args),
        stopOnEntry,
        ...(adapter === "auto" ? {} : { adapter }),
      }),
    );
  };

  const attach = (event: FormEvent) => {
    event.preventDefault();
    const text = attachTarget.trim();
    const pidMatch = /^pid\s*(\d+)$/iu.exec(text);
    const port = /^\d+$/u.test(text) ? Number(text) : undefined;
    if (!pidMatch && port === undefined) {
      setMessage("Enter an inspector or debug server port (for example 9229) or a process id as “pid 1234”.");
      return;
    }
    setConsoleResults([]);
    void run(() => service.attach({ workspace, adapter: attachAdapter, ...(pidMatch ? { pid: Number(pidMatch[1]) } : { port: port! }) }));
  };

  const control = (action: DebugControlAction) => {
    if (!sessionId) return;
    void run(() => service.control({ workspace, sessionId, action, ...(session?.stop?.threadId !== undefined ? { threadId: session.stop.threadId } : {}) }));
  };

  const evaluateConsole = (event: FormEvent) => {
    event.preventDefault();
    const expression = consoleInput.trim();
    if (!expression || !sessionId) return;
    setConsoleInput("");
    service
      .evaluate({ workspace, sessionId, expression, context: "repl", ...(stopped && selectedFrame !== null ? { frameId: selectedFrame } : {}) })
      .then(
        (result) => setConsoleResults((current) => [...current.slice(-99), { expression, text: result.result, error: false }]),
        (error: unknown) => setConsoleResults((current) => [...current.slice(-99), { expression, text: getErrorMessage(error), error: true }]),
      );
  };

  const addWatch = (event: FormEvent) => {
    event.preventDefault();
    const expression = newWatch.trim();
    if (!expression || watches.includes(expression)) return;
    const next = [...watches, expression].slice(-50);
    setWatches(next);
    writeWatches(workspaceKey, next);
    setNewWatch("");
  };

  const removeWatch = (expression: string) => {
    const next = watches.filter((entry) => entry !== expression);
    setWatches(next);
    writeWatches(workspaceKey, next);
  };

  const detected = adapters ?? [];
  const breakpoints = snapshot?.breakpoints ?? [];

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto" data-testid="run-debug-debug">
      {live ? (
        <div className="flex shrink-0 flex-col gap-1 px-3 py-2">
          <div className="flex items-center gap-0.5" role="toolbar" aria-label="Debug controls">
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Continue" title="Continue" disabled={!stopped || busy} onClick={() => control("continue")} data-testid="debug-continue">
              <PlayIcon />
            </Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Pause" title="Pause" disabled={session?.state !== "running" || busy} onClick={() => control("pause")} data-testid="debug-pause">
              <PauseIcon />
            </Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Step over" title="Step over" disabled={!stopped || busy} onClick={() => control("stepOver")} data-testid="debug-step-over">
              <RedoIcon />
            </Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Step into" title="Step into" disabled={!stopped || busy} onClick={() => control("stepIn")} data-testid="debug-step-in">
              <ArrowDownToLineIcon />
            </Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Step out" title="Step out" disabled={!stopped || busy} onClick={() => control("stepOut")} data-testid="debug-step-out">
              <ArrowUpFromLineIcon />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Stop"
              title={session?.kind === "attach" ? "Disconnect (the program keeps running)" : "Stop the program"}
              disabled={busy && session?.state === "starting"}
              onClick={() => sessionId && void run(() => service.stop({ workspace, sessionId }))}
              data-testid="debug-stop"
            >
              <SquareIcon />
            </Button>
            <span className="ml-2 min-w-0 truncate text-ui-sm text-foreground-subtle" title={session?.label}>
              You · {session?.label}
            </span>
          </div>
          <p className="text-ui-sm text-foreground" role="status" data-testid="debug-state">
            {snapshot ? stateLine(snapshot, workspace.workspacePath) : ""}
          </p>
        </div>
      ) : (
        <div className="flex shrink-0 flex-col gap-3 px-3 py-3">
          {session?.state === "ended" ? (
            <div className="flex items-center gap-2 text-ui-sm text-foreground-subtle" data-testid="debug-state">
              <span className="min-w-0 flex-1 truncate">
                {session.label}: {stateLine(snapshot!, workspace.workspacePath)}
              </span>
              <Button type="button" size="sm" variant="ghost" onClick={() => void run(() => service.clearEnded({ workspace }))}>
                Clear
              </Button>
            </div>
          ) : null}
          {adapters !== null && detected.length === 0 ? (
            <p className="text-ui-base text-foreground-subtle">
              No debugger was found on this Mac. Install Node.js, Python with debugpy, or Xcode (lldb-dap); Orvlet uses the ones already installed and never downloads one.
            </p>
          ) : (
            <>
              <form className="flex flex-col gap-1.5" onSubmit={launch} aria-label="Start a program in the debugger">
                <label className="text-ui-sm font-medium text-foreground" htmlFor="debug-program">
                  Program
                </label>
                <Input id="debug-program" size="sm" placeholder="src/index.ts" value={program} onChange={(event) => setProgram(event.target.value)} data-testid="debug-program" />
                <Input size="sm" placeholder="Arguments (optional)" aria-label="Arguments" value={args} onChange={(event) => setArgs(event.target.value)} />
                <div className="flex flex-wrap items-center gap-2">
                  <Select value={adapter} onValueChange={(value) => setAdapter(value as "auto" | DebugAdapterName)}>
                    <SelectTrigger size="sm" className="min-w-0" aria-label="Debugger">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="start">
                      <SelectItem value="auto">Choose by file type</SelectItem>
                      {detected.map((entry) => (
                        <SelectItem key={entry.name} value={entry.name}>
                          {entry.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <label className="flex items-center gap-1.5 text-ui-sm text-foreground">
                    <Checkbox checked={stopOnEntry} onCheckedChange={(value) => setStopOnEntry(value === true)} aria-label="Stop at the first line" />
                    Stop at the first line
                  </label>
                  <Button type="submit" size="sm" disabled={busy || !canRun} className="ml-auto" data-testid="debug-launch">
                    <PlayIcon />
                    Start debugging
                  </Button>
                </div>
              </form>
              <form className="flex flex-col gap-1.5" onSubmit={attach} aria-label="Attach to a running program">
                <label className="text-ui-sm font-medium text-foreground" htmlFor="debug-attach-target">
                  Attach to a running program on this Mac
                </label>
                <div className="flex items-center gap-2">
                  <Select value={attachAdapter} onValueChange={(value) => setAttachAdapter(value as DebugAdapterName)}>
                    <SelectTrigger size="sm" className="min-w-0" aria-label="Debugger to attach with">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="start">
                      {detected.map((entry) => (
                        <SelectItem key={entry.name} value={entry.name}>
                          {entry.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Input
                    id="debug-attach-target"
                    size="sm"
                    placeholder="Port (9229) or pid 1234"
                    value={attachTarget}
                    onChange={(event) => setAttachTarget(event.target.value)}
                  />
                  <Button type="submit" size="sm" variant="outline" disabled={busy || !canRun}>
                    Attach
                  </Button>
                </div>
              </form>
            </>
          )}
        </div>
      )}

      {message ? (
        <p className="shrink-0 px-3 pb-2 text-ui-sm text-destructive" role="alert" data-testid="debug-message">
          {message}
        </p>
      ) : null}
      {snapshot?.warning ? <p className="shrink-0 px-3 pb-2 text-ui-sm text-foreground-subtle">{snapshot.warning}</p> : null}

      {stopped ? (
        <>
          <SectionHeading>Call stack</SectionHeading>
          <ol className="pb-1" aria-label="Call stack" data-testid="debug-call-stack">
            {frames.map((frame) => (
              <li key={frame.id}>
                <button
                  type="button"
                  className={cn(
                    "flex w-full min-w-0 items-baseline gap-2 px-3 py-0.5 text-left text-ui-sm hover:bg-surface",
                    frame.id === selectedFrame && "bg-surface",
                    frame.subtle && "text-foreground-subtlest",
                  )}
                  onClick={() => {
                    setSelectedFrame(frame.id);
                    if (frame.path) onOpenFile(frame.path, frame.line);
                  }}
                >
                  <span className={cn("min-w-0 truncate font-mono", frame.subtle ? "text-foreground-subtlest" : "text-foreground")}>{frame.name}</span>
                  <span className="ml-auto shrink-0 truncate font-mono text-foreground-subtle">
                    {frame.path ? `${relativeToWorkspace(frame.path, workspace.workspacePath)}:${frame.line}` : ""}
                  </span>
                </button>
              </li>
            ))}
          </ol>
          <SectionHeading>Variables</SectionHeading>
          <div role="tree" aria-label="Variables" className="pb-1" data-testid="debug-variables">
            {scopes.map((scope) => (
              <div key={`${scope.name}:${scope.reference}`}>
                <div className="px-3 py-0.5 text-ui-sm font-medium text-foreground-subtle">{scope.name}</div>
                {scope.error ? <div className="px-6 text-ui-sm text-destructive">{scope.error}</div> : null}
                {scope.variables === null && scope.reference > 0 ? (
                  <VariableRow variable={{ name: scope.name, value: "(large; expand to load)", variablesReference: scope.reference }} depth={1} load={loadVariables} />
                ) : (
                  scope.variables?.map((variable) => <VariableRow key={`${scope.reference}:${variable.name}`} variable={variable} depth={1} load={loadVariables} />)
                )}
              </div>
            ))}
          </div>
        </>
      ) : null}

      <SectionHeading>Watch</SectionHeading>
      <div className="pb-1" data-testid="debug-watch">
        {watches.map((expression) => (
          <div key={expression} className="group flex min-w-0 items-baseline gap-1 px-3 py-0.5 font-mono text-ui-sm">
            <span className="shrink-0 text-foreground">{expression}</span>
            <span className="shrink-0 text-foreground-subtle">=</span>
            <span className={cn("min-w-0 flex-1 truncate", watchValues[expression]?.error ? "text-destructive" : "text-foreground-subtle")}>
              {stopped ? (watchValues[expression]?.value ?? "…") : "not paused"}
            </span>
            <Button type="button" size="icon-xs" variant="ghost" aria-label={`Remove watch ${expression}`} className="opacity-0 group-hover:opacity-100" onClick={() => removeWatch(expression)}>
              <XIcon />
            </Button>
          </div>
        ))}
        <form className="flex items-center gap-1 px-3 py-1" onSubmit={addWatch}>
          <Input size="xs" placeholder="Add an expression to watch" aria-label="Watch expression" value={newWatch} onChange={(event) => setNewWatch(event.target.value)} />
          <Button type="submit" size="icon-xs" variant="ghost" aria-label="Add watch expression">
            <PlusIcon />
          </Button>
        </form>
      </div>

      <SectionHeading
        actions={
          breakpoints.length > 0 ? (
            <Button type="button" size="xs" variant="ghost" onClick={() => void run(() => service.clearBreakpoints({ workspace }))}>
              Remove all
            </Button>
          ) : null
        }
      >
        Breakpoints
      </SectionHeading>
      <ul className="pb-1" aria-label="Breakpoints" data-testid="debug-breakpoints">
        {breakpoints.length === 0 ? <li className="px-3 py-0.5 text-ui-sm text-foreground-subtle">Click left of a line number in the editor to add one.</li> : null}
        {breakpoints.map((breakpoint) => (
          <li key={`${breakpoint.path}:${breakpoint.line}`} className="group flex min-w-0 items-center gap-2 px-3 py-0.5 text-ui-sm">
            <span
              className={cn(
                "size-2 shrink-0 rounded-full",
                breakpoint.verified === false ? "border border-destructive" : breakpoint.verified ? "bg-destructive" : "bg-destructive/70",
              )}
              aria-hidden
            />
            <button type="button" className="min-w-0 truncate text-left font-mono text-foreground hover:underline" onClick={() => onOpenFile(breakpoint.path, breakpoint.line)} title={breakpoint.message}>
              {relativeToWorkspace(breakpoint.path, workspace.workspacePath)}:{breakpoint.line}
            </button>
            {editingCondition === `${breakpoint.path}:${breakpoint.line}` ? (
              <form
                className="min-w-0 flex-1"
                onSubmit={(event) => {
                  event.preventDefault();
                  setEditingCondition(null);
                  void run(() => service.setBreakpointCondition({ workspace, path: breakpoint.path, line: breakpoint.line, condition: conditionDraft }));
                }}
              >
                <Input
                  size="xs"
                  autoFocus
                  className="font-mono"
                  aria-label="Stop only when this expression is true"
                  placeholder="Stop only when… (empty: always)"
                  value={conditionDraft}
                  onChange={(event) => setConditionDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setEditingCondition(null);
                  }}
                />
              </form>
            ) : (
              <>
                {breakpoint.condition ? <span className="min-w-0 truncate font-mono text-foreground-subtle">if {breakpoint.condition}</span> : null}
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="ml-auto opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                  onClick={() => {
                    setConditionDraft(breakpoint.condition ?? "");
                    setEditingCondition(`${breakpoint.path}:${breakpoint.line}`);
                  }}
                >
                  Condition
                </Button>
              </>
            )}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={`Remove breakpoint at line ${breakpoint.line}`}
              className="opacity-0 group-hover:opacity-100"
              onClick={() => void run(() => service.removeBreakpoint({ workspace, path: breakpoint.path, line: breakpoint.line }))}
            >
              <Trash2Icon />
            </Button>
          </li>
        ))}
      </ul>

      <SectionHeading>Debug console</SectionHeading>
      <div className="flex min-h-32 flex-col px-3 pb-3">
        <pre
          ref={outputRef}
          className="max-h-64 min-h-16 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-2 font-mono text-ui-sm text-foreground"
          data-testid="debug-output"
        >
          {session?.outputDropped ? "(earlier output was dropped)\n" : ""}
          {session?.output ?? ""}
          {consoleResults.map((entry, index) => (
            <span key={index} className={entry.error ? "text-destructive" : undefined}>
              {`› ${entry.expression}\n${entry.text}\n`}
            </span>
          ))}
        </pre>
        <form className="mt-1" onSubmit={evaluateConsole}>
          <Input
            size="sm"
            className="font-mono"
            placeholder={live ? "Evaluate an expression (it can change the program)" : "Start a session to evaluate expressions"}
            aria-label="Evaluate an expression"
            disabled={!live}
            value={consoleInput}
            onChange={(event) => setConsoleInput(event.target.value)}
            data-testid="debug-console-input"
          />
        </form>
      </div>
    </div>
  );
}
