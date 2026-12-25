/**
 * The workflow library (specs/terminal-workbench.md, "Workflows"): project, personal and built-in
 * Markdown workflows, a parameter form, and each step inserted or run in a chosen terminal of this
 * project. Also hosts the command forms read from `--help`.
 */
import { CornerDownLeft, Play } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BUILTIN_SHELL_RUNBOOKS,
  filterRunbooks,
  parseRunbookMarkdown,
  renderParameterizedCode,
  unresolvedParameters,
  type ShellRunbook,
} from "@orvlet/shared";
import { assessShellCommandRisk } from "@orvlet/shared/terminal-insertion";
import type { TerminalWorkflowSource } from "@orvlet/shared/terminal-workbench-protocol";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { logger } from "@/logger.js";
import { sendTextToTerminal, useTerminalInstances } from "@/terminal/terminalInstanceRegistry.js";
import { TerminalHelpForm } from "@/terminal/TerminalHelpForm.js";
import { TerminalTargetSelect, resolveTargetTerminal } from "@/terminal/TerminalTargetSelect.js";
import { NEW_WORKFLOW_TEMPLATE, TerminalWorkflowEditor, slugifyWorkflowName } from "@/terminal/TerminalWorkflowEditor.js";
import { useTerminalWorkbenchService } from "@/terminal/useTerminalWorkbench.js";

type WorkflowSourceLabel = TerminalWorkflowSource | "builtin";

interface LibraryWorkflow extends ShellRunbook {
  source: WorkflowSourceLabel;
  name: string;
}

const SOURCE_TITLE: Record<WorkflowSourceLabel, string> = { project: "Project", personal: "Personal", builtin: "Built-in" };

export function TerminalWorkflowsDialog({
  open,
  onOpenChange,
  workspacePath,
  workspaceKey,
  isLocal,
  activeSessionId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceKey: string;
  isLocal: boolean;
  activeSessionId: string | null;
}) {
  const service = useTerminalWorkbenchService();
  const terminals = useTerminalInstances().filter((entry) => entry.workspaceKey === workspaceKey);
  const [tab, setTab] = useState<"library" | "help">("library");
  const [files, setFiles] = useState<LibraryWorkflow[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [targetId, setTargetId] = useState<string | null>(activeSessionId);
  const [editing, setEditing] = useState<{ source: TerminalWorkflowSource; name: string; markdown: string; existing: boolean } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const reload = useCallback(async () => {
    if (!service) return;
    try {
      const result = await service.listWorkflows(isLocal ? { workspacePath } : {});
      setFiles(result.workflows.map((file) => ({ ...parseRunbookMarkdown(file.markdown, `${file.source}:${file.name}`, file.name), source: file.source, name: file.name })));
      setWarnings(result.warnings);
    } catch (error) {
      logger.warn("[TerminalWorkflows] listing failed", error);
      setWarnings([error instanceof Error ? error.message : String(error)]);
    }
  }, [isLocal, service, workspacePath]);

  useEffect(() => {
    if (open) {
      void reload();
      setTargetId(activeSessionId);
    }
  }, [activeSessionId, open, reload]);

  const library: LibraryWorkflow[] = useMemo(
    () => [...files, ...BUILTIN_SHELL_RUNBOOKS.map((runbook) => ({ ...runbook, source: "builtin" as const, name: runbook.id }))],
    [files],
  );
  const shown = filterRunbooks(library, query);
  const selected = library.find((workflow) => workflow.id === selectedId) ?? shown[0] ?? null;
  const target = resolveTargetTerminal(terminals, targetId);
  const defaults = Object.fromEntries((selected?.parameters ?? []).map((parameter) => [parameter.name, parameter.defaultValue ?? ""]));

  useEffect(() => {
    setValues({});
    setConfirmDelete(false);
  }, [selected?.id]);

  const send = (code: string, run: boolean) => {
    if (!target) return;
    const outcome = sendTextToTerminal(target, code, { run });
    if (!outcome.ok) toast(outcome.message);
    else if (!run) toast(`Inserted into ${target.label}. Press Return in the terminal to run it.`);
  };

  const remove = async () => {
    if (!service || !selected || selected.source === "builtin") return;
    try {
      await service.deleteWorkflow({ source: selected.source, ...(selected.source === "project" ? { workspacePath } : {}), name: selected.name });
      setSelectedId(null);
      await reload();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[80vh] max-w-5xl flex-col" data-testid="terminal-workflows">
        <DialogHeader>
          <DialogTitle>Workflows</DialogTitle>
          <DialogDescription>Parameterized shell steps. A step reaches a terminal only when you insert or run it.</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2">
          {(["library", "help"] as const).map((value) => (
            <Button key={value} type="button" size="sm" variant={tab === value ? "secondary" : "ghost"} onClick={() => setTab(value)}>
              {value === "library" ? "Library" : "From --help"}
            </Button>
          ))}
          <span className="flex-1" />
          <TerminalTargetSelect terminals={terminals} value={target?.sessionId ?? null} onChange={setTargetId} />
        </div>
        {!service ? <p className="text-ui-sm text-foreground-subtle">Saved workflows are not available in this window; built-in workflows still work.</p> : null}
        {tab === "help" ? (
          <TerminalHelpForm
            service={service}
            workspacePath={workspacePath}
            isLocal={isLocal}
            target={target}
            onSaveAsWorkflow={(markdown) => {
              setTab("library");
              setEditing({ source: isLocal ? "project" : "personal", name: slugifyWorkflowName(markdown.split("\n")[0] ?? ""), markdown, existing: false });
            }}
          />
        ) : editing && service ? (
          <TerminalWorkflowEditor
            service={service}
            workspacePath={workspacePath}
            isLocal={isLocal}
            initial={editing}
            onCancel={() => setEditing(null)}
            onSaved={(saved) => {
              setEditing(null);
              setSelectedId(`${saved.source}:${saved.name}`);
              void reload();
            }}
          />
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-[16rem_1fr] gap-3">
            <div className="flex min-h-0 flex-col gap-2">
              <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search workflows" aria-label="Search workflows" />
              <ul className="min-h-0 flex-1 overflow-auto">
                {shown.map((workflow) => (
                  <li key={workflow.id}>
                    <button
                      type="button"
                      className={cn("w-full rounded-md px-2 py-1 text-left hover:bg-hover", selected?.id === workflow.id && "bg-hover")}
                      onClick={() => setSelectedId(workflow.id)}
                      data-testid="terminal-workflow-item"
                    >
                      <span className="block truncate text-ui-base text-foreground">{workflow.title}</span>
                      <span className="block truncate text-ui-xs text-foreground-subtle">
                        {SOURCE_TITLE[workflow.source]}
                        {workflow.tags.length > 0 ? ` · ${workflow.tags.join(", ")}` : ""}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {warnings.map((warning) => (
                <p key={warning} className="text-ui-xs text-warning">
                  {warning}
                </p>
              ))}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!service}
                onClick={() => setEditing({ source: isLocal ? "project" : "personal", name: "new-workflow", markdown: NEW_WORKFLOW_TEMPLATE, existing: false })}
              >
                New workflow
              </Button>
            </div>
            {selected ? (
              <div className="flex min-h-0 flex-col gap-2 overflow-auto">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-ui-lg font-medium text-foreground">{selected.title}</p>
                    <p className="text-ui-sm text-foreground-subtle">{selected.description}</p>
                    <p className="text-ui-xs text-foreground-subtle">
                      {SOURCE_TITLE[selected.source]}
                      {selected.source === "project" ? " · from this project's .orvlet/workflows; check each step before running it" : ""}
                    </p>
                  </div>
                  {selected.source === "builtin" ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!service}
                      onClick={() => setEditing({ source: "personal", name: selected.id.replace(/^builtin-/, ""), markdown: selected.markdownContent, existing: false })}
                    >
                      Copy to Personal
                    </Button>
                  ) : (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!service}
                        onClick={() => setEditing({ source: selected.source as TerminalWorkflowSource, name: selected.name, markdown: selected.markdownContent, existing: true })}
                      >
                        Edit
                      </Button>
                      {confirmDelete ? (
                        <Button type="button" size="sm" variant="destructive" onClick={() => void remove()}>
                          Delete {selected.name}.md
                        </Button>
                      ) : (
                        <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmDelete(true)}>
                          Delete
                        </Button>
                      )}
                    </>
                  )}
                </div>
                {selected.parameters.length > 0 ? (
                  <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1">
                    {selected.parameters.map((parameter) => (
                      <label key={parameter.name} className="contents">
                        <span className="font-mono text-ui-sm text-foreground" title={parameter.description}>
                          {parameter.name}
                        </span>
                        <Input
                          value={values[parameter.name] ?? parameter.defaultValue ?? ""}
                          onChange={(event) => setValues((current) => ({ ...current, [parameter.name]: event.target.value }))}
                          placeholder={parameter.description ?? parameter.name}
                          aria-label={parameter.name}
                        />
                      </label>
                    ))}
                  </div>
                ) : null}
                <ol className="flex flex-col gap-2">
                  {selected.blocks.map((block, index) => {
                    const rendered = renderParameterizedCode(block.code, values, defaults);
                    const missing = unresolvedParameters(rendered);
                    const risk = assessShellCommandRisk(rendered);
                    return (
                      <li key={block.id} className="rounded-md border border-border px-2 py-1.5" data-testid="terminal-workflow-step">
                        <div className="flex items-start gap-2">
                          <span className="text-ui-xs text-foreground-subtle">{index + 1}</span>
                          <pre className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-ui-sm text-foreground">{rendered}</pre>
                          <Button type="button" size="sm" variant="outline" disabled={!target || missing.length > 0} onClick={() => send(rendered, false)}>
                            <CornerDownLeft />
                            Insert
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={!target || missing.length > 0 || risk.risky}
                            title={risk.risky ? "Risky steps can only be inserted" : undefined}
                            onClick={() => send(rendered, true)}
                          >
                            <Play />
                            Run
                          </Button>
                        </div>
                        {missing.length > 0 ? <p className="text-ui-xs text-warning">Fill in {missing.join(", ")}.</p> : null}
                        {risk.risky ? <p className="text-ui-xs text-warning">{risk.reasons.join(", ")}.</p> : null}
                      </li>
                    );
                  })}
                </ol>
              </div>
            ) : (
              <p className="text-ui-sm text-foreground-subtle">No workflows match.</p>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
