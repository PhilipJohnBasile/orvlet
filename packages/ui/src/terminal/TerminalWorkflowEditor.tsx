/**
 * Creating and editing a Markdown workflow (specs/terminal-workbench.md, "Workflows"), with a live
 * preview of what the library will read from it.
 */
import { useMemo, useState } from "react";
import { parseRunbookMarkdown } from "@orvlet/shared";
import type { TerminalWorkflowSource } from "@orvlet/shared/terminal-workbench-protocol";
import type { ITerminalWorkbenchService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export const NEW_WORKFLOW_TEMPLATE = `---
description: What this workflow does.
tags: [example]
parameters:
  NAME: What to greet | world
---
# New workflow

\`\`\`bash
echo "Hello, {{NAME}}"
\`\`\`
`;

export function slugifyWorkflowName(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "workflow"
  );
}

export function TerminalWorkflowEditor({
  service,
  workspacePath,
  isLocal,
  initial,
  onSaved,
  onCancel,
}: {
  service: ITerminalWorkbenchService;
  workspacePath: string;
  isLocal: boolean;
  initial: { source: TerminalWorkflowSource; name: string; markdown: string; existing: boolean };
  onSaved: (saved: { source: TerminalWorkflowSource; name: string }) => void;
  onCancel: () => void;
}) {
  const [markdown, setMarkdown] = useState(initial.markdown);
  const [name, setName] = useState(initial.name);
  const [source, setSource] = useState<TerminalWorkflowSource>(isLocal ? initial.source : "personal");
  const [saving, setSaving] = useState(false);
  const preview = useMemo(() => parseRunbookMarkdown(markdown, "preview", "Untitled workflow"), [markdown]);
  const nameValid = /^[a-z0-9][a-z0-9-]{0,63}$/.test(name);

  const save = async () => {
    setSaving(true);
    try {
      await service.saveWorkflow({
        source,
        ...(source === "project" ? { workspacePath } : {}),
        name,
        markdown,
      });
      toast(`Saved ${name}.md`);
      onSaved({ source, name });
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="terminal-workflow-editor">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={initial.existing}
          aria-label="File name"
          placeholder="file-name"
          className="w-48 font-mono"
        />
        <span className="text-ui-sm text-foreground-subtle">.md in</span>
        <Select value={source} disabled={initial.existing || !isLocal} onValueChange={(nextValue) => setSource(nextValue as TerminalWorkflowSource)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Where to save">
<SelectValue />
</SelectTrigger>
<SelectContent>
          <SelectItem value="personal">Personal workflows</SelectItem>
          {isLocal ? <SelectItem value="project">This project (.orvlet/workflows)</SelectItem> : null}
        </SelectContent>
</Select>
        {!nameValid ? <span className="text-ui-xs text-destructive">Use lower-case letters, digits and hyphens.</span> : null}
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-2 gap-2">
        <Textarea
          value={markdown}
          onChange={(event) => setMarkdown(event.target.value)}
          spellCheck={false}
          aria-label="Workflow Markdown"
          className="min-h-64 font-mono text-ui-sm"
        />
        <div className="min-h-0 overflow-auto rounded-md border border-border px-2 py-1.5">
          <p className="text-ui-base font-medium text-foreground">{preview.title}</p>
          <p className="text-ui-sm text-foreground-subtle">{preview.description}</p>
          <p className="mt-1 text-ui-xs text-foreground-subtle">
            Parameters: {preview.parameters.map((parameter) => parameter.name).join(", ") || "none"}
          </p>
          {preview.blocks.map((block, index) => (
            <pre key={block.id} className="mt-1 whitespace-pre-wrap break-all rounded-sm bg-card px-1.5 py-1 font-mono text-ui-xs text-foreground">
              {index + 1}. {block.code}
            </pre>
          ))}
          {preview.blocks.length === 0 ? <p className="mt-1 text-ui-xs text-warning">Add fenced bash, sh, zsh or shell blocks as steps.</p> : null}
        </div>
      </div>
      <div className="flex gap-2">
        <Button type="button" onClick={() => void save()} disabled={!nameValid || saving || !markdown.trim()}>
          Save
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
