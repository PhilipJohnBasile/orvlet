/**
 * Rich multi-line input for a coding agent running in a terminal (specs/herd.md, row 2498): the
 * terminal toolbar recognises the agent from its foreground program, shows its mark and status,
 * and this composer sends a whole prompt through the terminal's bracketed paste. Enter sends,
 * Shift+Enter adds a line; nothing is sent until the user presses Send or Enter.
 */
import { ArrowUp, X } from "lucide-react";
import { useCallback, useRef, useState, type KeyboardEvent } from "react";
import type { OrvletPaneView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { herdStatusLabel } from "@/herd/herdStatusText.js";
import { terminalAgentBrand } from "@/terminal/terminalAgentCatalog.js";
import { sendTextToTerminal, type TerminalInstanceEntry } from "@/terminal/terminalInstanceRegistry.js";

export function TerminalAgentComposer({
  entry,
  agent,
  onClose,
}: {
  entry: TerminalInstanceEntry;
  agent: OrvletPaneView;
  onClose: () => void;
}) {
  const brand = terminalAgentBrand(agent.agent ?? "");
  const [text, setText] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const send = useCallback(() => {
    if (!text.trim()) return;
    const outcome = sendTextToTerminal(entry, text, { run: true });
    if (!outcome.ok) {
      toast(outcome.message);
      return;
    }
    setText("");
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [entry, text]);
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  };
  if (!brand) return null;
  const Icon = brand.icon;
  return (
    <div
      className="flex shrink-0 flex-col gap-1 border-t border-border bg-background px-2 py-1.5"
      data-testid="terminal-agent-composer"
      data-agent={brand.id}
    >
      <div className="flex min-w-0 items-center gap-1.5 text-ui-sm">
        <Icon className="size-3.5 shrink-0" style={{ color: brand.color }} aria-hidden="true" />
        <span className="shrink-0 font-medium text-foreground">{brand.label}</span>
        <span
          className="shrink-0 rounded-md bg-surface-subtle px-1 text-ui-xs text-foreground-subtle"
          data-testid="terminal-agent-composer-status"
        >
          {herdStatusLabel(agent.status)}
        </span>
        <span className="min-w-0 flex-1 truncate text-ui-xs text-foreground-subtle">
          Enter sends · Shift+Enter adds a line
        </span>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label="Close agent input"
          data-testid="terminal-agent-composer-close"
          onClick={onClose}
        >
          <X />
        </Button>
      </div>
      <div className="flex items-end gap-1">
        <Textarea
          ref={textareaRef}
          autoFocus
          value={text}
          rows={Math.min(6, Math.max(2, text.split("\n").length))}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={`Message ${brand.label}`}
          aria-label={`Message ${brand.label}`}
          spellCheck={false}
          data-testid="terminal-agent-composer-input"
          className="min-h-12 flex-1 font-mono text-ui-sm"
        />
        <Button
          type="button"
          size="icon-sm"
          aria-label="Send to agent"
          data-testid="terminal-agent-composer-send"
          disabled={!text.trim()}
          onClick={send}
        >
          <ArrowUp />
        </Button>
      </div>
    </div>
  );
}
