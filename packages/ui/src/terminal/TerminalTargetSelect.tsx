/**
 * The terminal a workflow step, command form or clip goes to (specs/terminal-workbench.md): the
 * terminals of this project in this window.
 */
import type { TerminalInstanceEntry } from "@/terminal/terminalInstanceRegistry.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export function TerminalTargetSelect({
  terminals,
  value,
  onChange,
}: {
  terminals: readonly TerminalInstanceEntry[];
  value: string | null;
  onChange: (sessionId: string) => void;
}) {
  if (terminals.length === 0) {
    return <span className="text-ui-sm text-foreground-subtle">Open a terminal in this project first.</span>;
  }
  return (
    <label className="flex items-center gap-2 text-ui-sm text-foreground">
      Terminal
      <Select value={value ?? terminals[0]!.sessionId} onValueChange={(nextValue) => onChange(nextValue)}>
<SelectTrigger size="sm" className="h-7 max-w-56 text-ui-sm" aria-label="Target terminal">
<SelectValue />
</SelectTrigger>
<SelectContent>
        {terminals.map((entry) => (
          <SelectItem value={entry.sessionId} key={entry.sessionId}>
            {entry.label}
          </SelectItem>
        ))}
      </SelectContent>
</Select>
    </label>
  );
}

/** The chosen terminal, or the first of the project. */
export function resolveTargetTerminal(terminals: readonly TerminalInstanceEntry[], sessionId: string | null): TerminalInstanceEntry | undefined {
  return terminals.find((entry) => entry.sessionId === sessionId) ?? terminals[0];
}
