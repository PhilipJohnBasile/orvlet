import type { SelectionFilterResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";

export function SelectionFilterDialog({
  input,
  cwd,
  command,
  setCommand,
  running,
  result,
  error,
  canReplace,
  replacementBlockReason,
  canOpenOutput,
  onRun,
  onCancel,
  onReplace,
  onOpenOutput,
  onClose,
}: {
  input: string;
  cwd: string;
  command: string;
  setCommand(value: string): void;
  running: boolean;
  result: SelectionFilterResult | null;
  error: string | null;
  canReplace: boolean;
  replacementBlockReason: string | null;
  canOpenOutput: boolean;
  onRun(): void;
  onCancel(): void;
  onReplace(): void;
  onOpenOutput(): void;
  onClose(): void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="max-h-[85vh] max-w-2xl overflow-auto"
        data-testid="selection-filter-dialog"
      >
        <DialogHeader>
          <DialogTitle>Filter selection through a command</DialogTitle>
          <DialogDescription>
            Send the selected text to standard input, then review the output before using it.
            Commands run with your normal shell access.
          </DialogDescription>
        </DialogHeader>
        <p className="break-all text-ui-sm text-foreground-subtle">Working directory: {cwd}</p>
        <label className="flex flex-col gap-1 text-ui-sm">
          Command
          <Input
            value={command}
            onChange={(event) => setCommand(event.target.value)}
            disabled={running}
            placeholder="For example: sort"
            autoComplete="off"
            spellCheck={false}
            data-testid="selection-filter-command"
          />
        </label>
        <details>
          <summary className="cursor-pointer text-ui-sm">
            Selected input ({input.length.toLocaleString()} characters)
          </summary>
          <pre
            className="max-h-32 overflow-auto whitespace-pre-wrap rounded border border-border p-2 font-mono text-ui-sm"
            data-testid="selection-filter-input"
          >
            {input}
          </pre>
        </details>
        <div className="flex items-center gap-2">
          <Button
            onClick={onRun}
            disabled={running || !command.trim()}
            data-testid="selection-filter-run"
          >
            {running ? "Running…" : "Run"}
          </Button>
          {running ? (
            <Button variant="outline" onClick={onCancel} data-testid="selection-filter-cancel">
              Cancel command
            </Button>
          ) : null}
        </div>
        {error || (result && result.status !== "succeeded") ? (
          <p
            role="alert"
            className="text-ui-sm text-destructive"
            data-testid="selection-filter-error"
          >
            {error ?? (result && result.status !== "succeeded" ? result.message : "")}
          </p>
        ) : null}
        {result?.status === "succeeded" ? (
          <section className="flex min-h-0 flex-col gap-1" aria-label="Command output">
            <p className="text-ui-sm text-foreground-subtle">
              Output ({result.stdout.length.toLocaleString()} characters)
              {result.stdout.endsWith("\n") ? " · ends with a newline" : ""}
            </p>
            <pre
              className="max-h-64 overflow-auto whitespace-pre-wrap rounded border border-border p-2 font-mono text-ui-sm"
              data-testid="selection-filter-output"
            >
              {result.stdout || ""}
            </pre>
            {!canReplace ? (
              <p role="status" className="text-ui-sm text-foreground-subtle">
                {replacementBlockReason}
              </p>
            ) : null}
          </section>
        ) : null}
        {result?.stderr ? (
          <details>
            <summary className="cursor-pointer text-ui-sm">Standard error</summary>
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap font-mono text-ui-sm">
              {result.stderr}
            </pre>
          </details>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
          {result?.status === "succeeded" ? (
            <>
              <Button
                variant="outline"
                onClick={onOpenOutput}
                disabled={!canOpenOutput}
                data-testid="selection-filter-open-output"
              >
                Open output
              </Button>
              <Button
                onClick={onReplace}
                disabled={!canReplace}
                data-testid="selection-filter-replace"
              >
                Replace selection
              </Button>
            </>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
