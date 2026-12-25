/**
 * The command editor under a terminal (specs/terminal-workbench.md, "Command editor"): multi-line
 * editing, a token inspector with risk warnings, and completions from well-known flags and this
 * window's command history (never from shell history files). Return runs the user's own text.
 */
import { TriangleAlert, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { getShellCompletions, parseAndInspectShellCommand, type ShellCompletionItem } from "@orvlet/shared";
import { recentDistinctCommands } from "@orvlet/shared/terminal-command-prediction";
import { assessShellCommandRisk } from "@orvlet/shared/terminal-insertion";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { sendTextToTerminal, type TerminalInstanceEntry } from "@/terminal/terminalInstanceRegistry.js";
import { readWindowCommandHistory } from "@/terminal/useTerminalWorkbench.js";

const TOKEN_LABEL: Record<string, string> = {
  program: "program",
  subcommand: "subcommand",
  flag: "flag",
  argument: "argument",
  operator: "operator",
  variable: "variable",
  redirect: "redirect",
};

/** The text with the completion applied at the cursor: history replaces the line, a flag the word. */
export function applyShellCompletion(text: string, cursor: number, item: ShellCompletionItem): { text: string; cursor: number } {
  if (item.kind === "history") return { text: item.insertText, cursor: item.insertText.length };
  const before = text.slice(0, cursor);
  const wordStart = before.search(/\S+$/);
  const start = wordStart < 0 ? cursor : wordStart;
  const next = `${text.slice(0, start)}${item.insertText}${text.slice(cursor)}`;
  return { text: next, cursor: start + item.insertText.length };
}

export function TerminalCommandEditor({ entry, onClose }: { entry: TerminalInstanceEntry; onClose: () => void }) {
  const [text, setText] = useState("");
  const [cursor, setCursor] = useState(0);
  const [highlight, setHighlight] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const history = useMemo(() => recentDistinctCommands(readWindowCommandHistory()), [entry]);
  const completions = useMemo(
    () => (text.trim() ? getShellCompletions(text, cursor, history).filter((item) => item.insertText !== text) : []),
    [cursor, history, text],
  );
  const inspected = useMemo(() => parseAndInspectShellCommand(text), [text]);
  const risk = useMemo(() => assessShellCommandRisk(text), [text]);

  const accept = (item: ShellCompletionItem) => {
    const next = applyShellCompletion(text, cursor, item);
    setText(next.text);
    setCursor(next.cursor);
    setHighlight(0);
    requestAnimationFrame(() => {
      textareaRef.current?.setSelectionRange(next.cursor, next.cursor);
      textareaRef.current?.focus();
    });
  };

  const run = () => {
    if (!text.trim()) return;
    const outcome = sendTextToTerminal(entry, text, { run: true });
    if (!outcome.ok) {
      toast(outcome.message);
      return;
    }
    setText("");
    setCursor(0);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  return (
    <div className="flex shrink-0 flex-col gap-1 border-t border-border bg-background px-2 py-1.5" data-testid="terminal-command-editor">
      <div className="flex items-start gap-2">
        <Textarea
          ref={textareaRef}
          autoFocus
          rows={Math.min(6, Math.max(2, text.split("\n").length))}
          value={text}
          spellCheck={false}
          aria-label="Command editor"
          placeholder="Type a command. Return runs it, Shift+Return adds a line, Tab completes."
          className="min-h-0 flex-1 resize-none font-mono text-ui-base"
          onChange={(event) => {
            setText(event.target.value);
            setCursor(event.target.selectionStart ?? event.target.value.length);
            setHighlight(0);
          }}
          onSelect={(event) => setCursor(event.currentTarget.selectionStart ?? 0)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onClose();
              entry.focus();
              return;
            }
            if (event.key === "Tab" && completions.length > 0) {
              event.preventDefault();
              accept(completions[Math.min(highlight, completions.length - 1)]!);
              return;
            }
            if ((event.key === "ArrowDown" || event.key === "ArrowUp") && completions.length > 0 && !text.includes("\n")) {
              event.preventDefault();
              setHighlight((current) =>
                event.key === "ArrowDown" ? (current + 1) % completions.length : (current - 1 + completions.length) % completions.length,
              );
              return;
            }
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              run();
            }
          }}
        />
        <div className="flex shrink-0 flex-col gap-1">
          <Button type="button" size="sm" onClick={run} disabled={!text.trim()}>
            Run
          </Button>
          <Button type="button" size="icon-sm" variant="ghost" aria-label="Close command editor" onClick={onClose}>
            <X />
          </Button>
        </div>
      </div>
      {completions.length > 0 ? (
        <ul className="flex max-h-28 flex-col overflow-auto rounded-md border border-border" role="listbox" aria-label="Completions">
          {completions.map((item, index) => (
            <li key={`${item.kind}:${item.label}`} role="option" aria-selected={index === highlight}>
              <button
                type="button"
                className={cn("flex w-full items-baseline gap-2 px-2 py-0.5 text-left hover:bg-hover", index === highlight && "bg-hover")}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => accept(item)}
              >
                <span className="truncate font-mono text-ui-sm text-foreground">{item.label}</span>
                <span className="shrink-0 text-ui-xs text-foreground-subtle">{item.detail ?? item.kind}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {inspected.tokens.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1" aria-label="Command inspector">
          {inspected.tokens.map((token) => (
            <span
              key={`${token.start}:${token.raw}`}
              title={token.description ?? TOKEN_LABEL[token.type]}
              className={cn(
                "rounded-sm border px-1 font-mono text-ui-xs",
                token.securityRisk === "high" ? "border-destructive text-destructive" : token.securityRisk === "medium" ? "border-warning text-warning" : "border-border text-foreground-subtle",
              )}
            >
              <span className="text-foreground">{token.raw.length > 40 ? `${token.raw.slice(0, 40)}…` : token.raw}</span> {TOKEN_LABEL[token.type]}
            </span>
          ))}
          <span className="text-ui-xs text-foreground-subtle">{inspected.explanation}</span>
        </div>
      ) : null}
      {risk.risky ? (
        <p className="flex items-center gap-1 text-ui-sm text-warning">
          <TriangleAlert className="size-3" />
          {risk.reasons.join(", ")}.
        </p>
      ) : null}
    </div>
  );
}
