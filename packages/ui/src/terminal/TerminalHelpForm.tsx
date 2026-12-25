/**
 * Command forms from `--help` (specs/terminal-workbench.md, "Command forms from `--help`"): the
 * Local Host runs the program's help without a shell; the parsed options become a form whose
 * command is inserted at a terminal prompt or saved as a workflow.
 */
import { useMemo, useState } from "react";
import { buildCliCommand, parseCliHelp, type CliFormValue, type CliHelpForm } from "@orvlet/shared/cli-help-form";
import type { ITerminalWorkbenchService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { sendTextToTerminal, type TerminalInstanceEntry } from "@/terminal/terminalInstanceRegistry.js";

interface LoadedForm {
  program: string;
  subcommands: string[];
  form: CliHelpForm;
  commandRun: string;
}

export function TerminalHelpForm({
  service,
  workspacePath,
  isLocal,
  target,
  onSaveAsWorkflow,
}: {
  service: ITerminalWorkbenchService | null;
  workspacePath: string;
  isLocal: boolean;
  target: TerminalInstanceEntry | undefined;
  onSaveAsWorkflow: (markdown: string) => void;
}) {
  const [program, setProgram] = useState("");
  const [subcommandText, setSubcommandText] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<LoadedForm | null>(null);
  const [values, setValues] = useState<Record<string, { enabled?: boolean; value?: string }>>({});
  const [args, setArgs] = useState("");
  const [optionFilter, setOptionFilter] = useState("");

  const read = async () => {
    if (!service) return;
    const subcommands = subcommandText.trim().split(/\s+/).filter(Boolean).slice(0, 3);
    setLoading(true);
    setError(null);
    try {
      const result = await service.readCommandHelp({ workspacePath, program: program.trim(), subcommands });
      if (!result.ok) {
        setError(result.message);
        setLoaded(null);
        return;
      }
      setLoaded({ program: program.trim(), subcommands, form: parseCliHelp(result.text), commandRun: result.command });
      setValues({});
      setArgs("");
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : String(readError));
    } finally {
      setLoading(false);
    }
  };

  const formValues: CliFormValue[] = useMemo(
    () => (loaded ? loaded.form.options.map((option) => ({ option, ...values[option.flags.join(",")] })) : []),
    [loaded, values],
  );
  const command = loaded ? buildCliCommand({ program: loaded.program, subcommands: loaded.subcommands, values: formValues, args }) : "";
  const shownOptions = loaded
    ? loaded.form.options.filter((option) =>
        `${option.flags.join(" ")} ${option.description}`.toLowerCase().includes(optionFilter.trim().toLowerCase()),
      )
    : [];

  if (!isLocal) return <p className="text-ui-sm text-foreground-subtle">Command forms are available in local projects.</p>;
  if (!service) return <p className="text-ui-sm text-foreground-subtle">Not available in this window.</p>;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="terminal-help-form">
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (program.trim()) void read();
        }}
      >
        <Input value={program} onChange={(event) => setProgram(event.target.value)} placeholder="Program, for example git" aria-label="Program" className="w-44 font-mono" />
        <Input value={subcommandText} onChange={(event) => setSubcommandText(event.target.value)} placeholder="Subcommands (optional)" aria-label="Subcommands" className="flex-1 font-mono" />
        <Button type="submit" disabled={!program.trim() || loading}>
          Read help
        </Button>
      </form>
      <p className="text-ui-xs text-foreground-subtle">
        Runs <code className="font-mono">{program.trim() || "program"} {subcommandText.trim()} --help</code> in {workspacePath}.
      </p>
      {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
      {loaded ? (
        <>
          {loaded.form.usage.length > 0 ? (
            <pre className="max-h-16 overflow-auto rounded-sm bg-card px-1.5 py-1 font-mono text-ui-xs text-foreground-subtle">{loaded.form.usage.join("\n")}</pre>
          ) : null}
          {loaded.form.subcommands.length > 0 && loaded.subcommands.length === 0 ? (
            <div className="flex flex-wrap gap-1 text-ui-xs">
              <span className="text-foreground-subtle">Subcommands:</span>
              {loaded.form.subcommands.slice(0, 40).map((sub) => (
                <button key={sub.name} type="button" className="rounded-sm border border-border px-1 font-mono hover:bg-hover" title={sub.description} onClick={() => setSubcommandText(sub.name)}>
                  {sub.name}
                </button>
              ))}
            </div>
          ) : null}
          <Input value={optionFilter} onChange={(event) => setOptionFilter(event.target.value)} placeholder={`Filter ${loaded.form.options.length} options`} aria-label="Filter options" />
          <ul className="min-h-0 flex-1 overflow-auto rounded-md border border-border">
            {loaded.form.options.length === 0 ? <li className="px-2 py-1 text-ui-sm text-foreground-subtle">No options were found in the help.</li> : null}
            {shownOptions.map((option) => {
              const key = option.flags.join(",");
              const current = values[key] ?? {};
              return (
                <li key={key} className="flex items-start gap-2 border-b border-border px-2 py-1 last:border-b-0">
                  {option.valueName && !option.valueOptional ? null : (
                    <Checkbox
                      className="mt-0.5"
                      checked={current.enabled === true}
                      onCheckedChange={(checked) => setValues((all) => ({ ...all, [key]: { ...current, enabled: checked === true } }))}
                      aria-label={option.flags.join(", ")}
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <code className="font-mono text-ui-sm text-foreground">
                      {option.flags.join(", ")}
                      {option.valueName ? ` ${option.valueOptional ? "[" : "<"}${option.valueName}${option.valueOptional ? "]" : ">"}` : ""}
                    </code>
                    {option.description ? <p className="text-ui-xs text-foreground-subtle">{option.description}</p> : null}
                  </div>
                  {option.valueName ? (
                    <Input
                      value={current.value ?? ""}
                      onChange={(event) => setValues((all) => ({ ...all, [key]: { ...current, value: event.target.value } }))}
                      placeholder={option.valueName}
                      aria-label={`${option.flags.join(", ")} value`}
                      className="w-40 font-mono"
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
          <Input value={args} onChange={(event) => setArgs(event.target.value)} placeholder="Other arguments (typed as is)" aria-label="Other arguments" className="font-mono" />
          <code className="block whitespace-pre-wrap break-all rounded-sm bg-card px-1.5 py-1 font-mono text-ui-sm text-foreground" data-testid="terminal-help-command">
            {command}
          </code>
          <div className="flex gap-2">
            <Button
              type="button"
              disabled={!target}
              onClick={() => {
                if (!target) return;
                const outcome = sendTextToTerminal(target, command);
                if (!outcome.ok) toast(outcome.message);
                else toast(`Inserted into ${target.label}. Press Return in the terminal to run it.`);
              }}
            >
              Insert
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                onSaveAsWorkflow(`# ${[loaded.program, ...loaded.subcommands].join(" ")}\nBuilt from \`${loaded.commandRun}\`.\n\n\`\`\`bash\n${command}\n\`\`\`\n`)
              }
            >
              Save as workflow
            </Button>
          </div>
        </>
      ) : null}
    </div>
  );
}
