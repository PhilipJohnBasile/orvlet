/**
 * The bar under a terminal (specs/terminal-workbench.md, "Failed commands" and "Next commands and
 * command mode"): a failed command with Suggest a fix / Ask Orvlet, predicted next commands as
 * chips, and command mode. Model requests go through the Local Host workbench service; results
 * that arrive after the block or request changed are dropped.
 */
import { MessageSquare, Play, Sparkles, Wand2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { predictNextCommands, recentDistinctCommands } from "@orvlet/shared/terminal-command-prediction";
import { assessShellCommandRisk } from "@orvlet/shared/terminal-insertion";
import type { TerminalAssistKind, TerminalAssistSuggestion } from "@orvlet/shared/terminal-workbench-protocol";
import type { ITerminalWorkbenchService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import type { TrackedBlock } from "@/terminal/terminalBlockTracker.js";
import { sendTextToTerminal, type TerminalInstanceEntry } from "@/terminal/terminalInstanceRegistry.js";
import { TerminalSuggestionList } from "@/terminal/TerminalSuggestionList.js";
import { askOrvletAboutBlock, outputTailForModel, type TerminalWorkspaceTarget } from "@/terminal/terminalWorkbenchActions.js";
import { readWindowCommandHistory } from "@/terminal/useTerminalWorkbench.js";

type AssistState =
  | { kind: "none" }
  | { kind: "failed"; block: TrackedBlock }
  | { kind: "next"; block: TrackedBlock; predictions: string[] }
  | { kind: "command" };

type RequestState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "done"; suggestions: TerminalAssistSuggestion[] }
  | { status: "error"; message: string };

let requestCounter = 0;

export function TerminalAssistBar({
  entry,
  target,
  service,
  isLocal,
  commandModeSignal,
}: {
  entry: TerminalInstanceEntry;
  target: TerminalWorkspaceTarget;
  service: ITerminalWorkbenchService | null;
  isLocal: boolean;
  /** Increments when ⌘I asks for command mode. */
  commandModeSignal: number;
}) {
  const [state, setState] = useState<AssistState>({ kind: "none" });
  const [request, setRequest] = useState<RequestState>({ status: "idle" });
  const [description, setDescription] = useState("");
  const activeRequest = useRef<string | null>(null);
  const autoFixed = useRef(new Set<string>());
  const assistAvailable = Boolean(service) && isLocal;

  const cancelActive = useCallback(() => {
    const id = activeRequest.current;
    activeRequest.current = null;
    if (id && service) void service.cancelAssist({ requestId: id }).catch(() => undefined);
  }, [service]);

  const ask = useCallback(
    async (kind: TerminalAssistKind, block: TrackedBlock | null, text?: string) => {
      if (!service || !isLocal) {
        setRequest({ status: "error", message: isLocal ? "Not available in this window." : "Terminal assist is available in local projects." });
        return;
      }
      cancelActive();
      const requestId = `${entry.sessionId.replace(/[^A-Za-z0-9_-]/g, "")}-${++requestCounter}`.slice(-80);
      activeRequest.current = requestId;
      setRequest({ status: "loading" });
      const recentCommands = recentDistinctCommands(readWindowCommandHistory(), 10).reverse();
      try {
        const result = await service.assist({
          requestId,
          kind,
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          ...(entry.shellIntegration ? { shell: entry.shellIntegration.shell } : {}),
          ...(block?.cwd ?? entry.cwd ? { cwd: block?.cwd ?? entry.cwd } : {}),
          ...(block ? { command: block.command, exitCode: block.exitCode, output: outputTailForModel(entry.tracker.getOutput(block)) } : {}),
          recentCommands,
          ...(text ? { request: text } : {}),
        });
        if (activeRequest.current !== requestId) return;
        activeRequest.current = null;
        setRequest(result.ok ? { status: "done", suggestions: result.suggestions } : { status: "error", message: result.message });
      } catch (error) {
        if (activeRequest.current !== requestId) return;
        activeRequest.current = null;
        logger.warn("[TerminalAssist] request failed", error);
        setRequest({ status: "error", message: error instanceof Error ? error.message : String(error) });
      }
    },
    [cancelActive, entry, isLocal, service, target.workspaceIdentity, target.workspacePath],
  );

  // Finished blocks decide what the bar shows; a new command hides it.
  useEffect(() => {
    const finished = entry.tracker.onDidFinishBlock((block) => {
      cancelActive();
      setRequest({ status: "idle" });
      if (block.status === "failed" && block.command) {
        setState({ kind: "failed", block });
        if (assistAvailable && !autoFixed.current.has(block.id) && block.commandVerified) {
          autoFixed.current.add(block.id);
          // Settings → Terminal → Suggest fixes for failed commands (opt-in).
          void readSuggestFixesSetting(entry).then((enabled) => {
            if (enabled) void ask("fix", block);
          });
        }
        return;
      }
      if (block.status === "success" && block.command && block.commandVerified) {
        const predictions = predictNextCommands(readWindowCommandHistory(), block.command, 3);
        setState(predictions.length > 0 ? { kind: "next", block, predictions } : { kind: "none" });
        return;
      }
      setState({ kind: "none" });
    });
    const changes = entry.tracker.onDidChange(() => {
      const blocks = entry.tracker.blocks();
      const last = blocks[blocks.length - 1];
      if (last?.status === "running") {
        setState((current) => (current.kind === "command" ? current : { kind: "none" }));
      }
    });
    return () => {
      finished.dispose();
      changes.dispose();
    };
  }, [ask, assistAvailable, cancelActive, entry, service]);

  useEffect(() => {
    if (commandModeSignal === 0) return;
    cancelActive();
    setRequest({ status: "idle" });
    setDescription("");
    setState({ kind: "command" });
  }, [cancelActive, commandModeSignal]);

  useEffect(() => cancelActive, [cancelActive]);

  const dismiss = () => {
    cancelActive();
    setRequest({ status: "idle" });
    setState({ kind: "none" });
    entry.focus();
  };

  if (state.kind === "none") return null;

  const results =
    request.status === "loading" ? (
      <p className="text-ui-sm text-foreground-subtle">Asking your model…</p>
    ) : request.status === "error" ? (
      <p className="text-ui-sm text-destructive">{request.message}</p>
    ) : request.status === "done" ? (
      <TerminalSuggestionList entry={entry} suggestions={request.suggestions} onUsed={dismiss} />
    ) : null;

  return (
    // Capped below the terminal so a short or narrow pane always keeps visible terminal rows.
    <div className="flex max-h-[40%] shrink-0 flex-col gap-1.5 overflow-y-auto border-t border-border bg-background px-2 py-1.5" data-testid="terminal-assist-bar">
      {state.kind === "failed" ? (
        <div className="flex items-center gap-2">
          <p className="min-w-0 flex-1 truncate text-ui-sm text-foreground">
            <code className="font-mono">{state.block.command}</code>
            <span className="text-destructive"> failed (exit {state.block.exitCode ?? "?"})</span>
          </p>
          <Button type="button" size="sm" variant="outline" disabled={!assistAvailable || request.status === "loading"} onClick={() => void ask("fix", state.block)}>
            <Wand2 />
            Suggest a fix
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              const where = askOrvletAboutBlock(target, state.block, entry.tracker);
              toast(where === "composer" ? "Added to the conversation. Review it and send." : "Added to the new task draft. Review it and send.");
            }}
          >
            <MessageSquare />
            Ask Orvlet
          </Button>
          <Button type="button" size="icon-sm" variant="ghost" onClick={dismiss} aria-label="Dismiss">
            <X />
          </Button>
        </div>
      ) : null}
      {state.kind === "next" ? (
        <div className="flex items-center gap-1.5 overflow-x-auto !scrollbar-hide" data-testid="terminal-next-commands">
          <span className="shrink-0 text-ui-sm text-foreground-subtle">Next:</span>
          {state.predictions.map((prediction) => {
            const risky = assessShellCommandRisk(prediction).risky;
            return (
              <span key={prediction} className="inline-flex shrink-0 items-center overflow-hidden rounded-md border border-border">
                <button
                  type="button"
                  className="max-w-72 truncate px-2 py-0.5 font-mono text-ui-sm text-foreground hover:bg-hover"
                  title="Insert at the prompt"
                  onClick={() => {
                    const outcome = sendTextToTerminal(entry, prediction);
                    if (!outcome.ok) toast(outcome.message);
                    else dismiss();
                  }}
                >
                  {prediction}
                </button>
                <button
                  type="button"
                  className="border-l border-border px-1.5 py-0.5 text-foreground-subtle hover:bg-hover disabled:opacity-40"
                  title={risky ? "Risky commands can only be inserted" : "Run this command"}
                  aria-label={`Run ${prediction}`}
                  disabled={risky}
                  onClick={() => {
                    const outcome = sendTextToTerminal(entry, prediction, { run: true });
                    if (!outcome.ok) toast(outcome.message);
                    else dismiss();
                  }}
                >
                  <Play className="size-3" />
                </button>
              </span>
            );
          })}
          <Button type="button" size="sm" variant="ghost" disabled={!assistAvailable || request.status === "loading"} onClick={() => void ask("next", null)}>
            <Sparkles />
            More suggestions
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setState({ kind: "command" })}>
            Describe a command…
          </Button>
          <Button type="button" size="icon-sm" variant="ghost" onClick={dismiss} aria-label="Dismiss">
            <X />
          </Button>
        </div>
      ) : null}
      {state.kind === "command" ? (
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (description.trim()) void ask("command", null, description.trim());
          }}
        >
          <Input
            autoFocus
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                dismiss();
              }
            }}
            placeholder="Describe what you want to do"
            aria-label="Describe what you want to do"
            disabled={!assistAvailable}
            className="flex-1"
          />
          <Button type="submit" size="sm" disabled={!assistAvailable || !description.trim() || request.status === "loading"}>
            Suggest
          </Button>
          <Button type="button" size="icon-sm" variant="ghost" onClick={dismiss} aria-label="Close">
            <X />
          </Button>
        </form>
      ) : null}
      {state.kind === "command" && !assistAvailable ? (
        <p className="text-ui-sm text-foreground-subtle">{isLocal ? "Not available in this window." : "Terminal assist is available in local projects."}</p>
      ) : null}
      {results}
    </div>
  );
}

/** Settings → Terminal → Suggest fixes for failed commands (off unless turned on). */
async function readSuggestFixesSetting(entry: TerminalInstanceEntry): Promise<boolean> {
  try {
    return (await entry.services.settingService.get()).terminalSuggestFixes === true;
  } catch {
    return false;
  }
}
