/**
 * Suggested commands with Insert and Run (specs/terminal-workbench.md, "Terminal assist (AI)").
 * Suggestions are untrusted text: shown as text, inserted only on Insert, run only on Run, and Run
 * is unavailable for risky commands.
 */
import { CornerDownLeft, Play, TriangleAlert } from "lucide-react";
import { assessShellCommandRisk } from "@orvlet/shared/terminal-insertion";
import type { TerminalAssistSuggestion } from "@orvlet/shared/terminal-workbench-protocol";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { sendTextToTerminal, type TerminalInstanceEntry } from "@/terminal/terminalInstanceRegistry.js";

export function TerminalSuggestionList({
  entry,
  suggestions,
  onUsed,
}: {
  entry: TerminalInstanceEntry;
  suggestions: readonly TerminalAssistSuggestion[];
  onUsed?: () => void;
}) {
  const send = (command: string, run: boolean) => {
    const outcome = sendTextToTerminal(entry, command, { run });
    if (!outcome.ok) {
      toast(outcome.message);
      return;
    }
    onUsed?.();
  };
  return (
    <ul className="flex flex-col gap-1.5" data-testid="terminal-suggestions">
      {suggestions.map((suggestion) => {
        const risk = assessShellCommandRisk(suggestion.command);
        return (
          <li key={suggestion.command} className="flex items-start gap-2 rounded-md border border-border bg-card px-2 py-1.5">
            <div className="min-w-0 flex-1">
              <code className="block whitespace-pre-wrap break-all font-mono text-ui-base text-foreground">{suggestion.command}</code>
              {suggestion.explanation ? <p className="text-ui-sm text-foreground-subtle">{suggestion.explanation}</p> : null}
              {risk.risky ? (
                <p className="mt-0.5 flex items-center gap-1 text-ui-sm text-warning">
                  <TriangleAlert className="size-3" />
                  {risk.reasons.join(", ")}. Insert it and check it before pressing Return.
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button type="button" size="sm" variant="outline" onClick={() => send(suggestion.command, false)} title="Insert at the prompt">
                <CornerDownLeft />
                Insert
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={risk.risky}
                onClick={() => send(suggestion.command, true)}
                title={risk.risky ? "Risky commands can only be inserted" : "Run this command in the terminal"}
              >
                <Play />
                Run
              </Button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
