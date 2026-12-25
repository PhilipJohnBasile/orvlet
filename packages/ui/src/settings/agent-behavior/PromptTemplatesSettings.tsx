// Settings → Agent behavior → Prompt templates (specs/prompt-templates.md): view and override the
// editable system prompt sections for all tasks or one profile, with a diff against the default and
// a reset. Locked sections carry safety and permission rules and cannot be changed.
import { useCallback, useEffect, useMemo, useState } from "react";
import { LockIcon } from "lucide-react";
import { diffLines } from "@orvlet/shared/skill-suggestions";
import {
  PROMPT_TEMPLATE_BUILTIN_VARIABLES,
  PROMPT_TEMPLATE_SECTIONS,
  isEditablePromptTemplateSectionId,
  type PromptTemplateSection,
  type PromptTemplatesFile,
} from "@orvlet/shared/prompt-templates";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { invalidateLocalDraftRuntimes } from "@/lib/orvletDraftSkillInvalidation.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

const SCOPES: Array<{ value: string; label: string }> = [
  { value: "global", label: "All tasks" },
  { value: "default", label: "Default profile" },
  { value: "reviewer", label: "Reviewer" },
  { value: "planner", label: "Planner" },
  { value: "orchestrator", label: "Orchestrator" },
];

function SectionEditor({
  section,
  scope,
  file,
  onSave,
}: {
  section: PromptTemplateSection;
  scope: string;
  file: PromptTemplatesFile;
  onSave: (sectionId: string, text: string | null) => Promise<void>;
}) {
  const id = section.id;
  const editable = !section.locked && isEditablePromptTemplateSectionId(id);
  const own = editable ? (scope === "global" ? file.global[id] : file.profiles[scope]?.[id]) : undefined;
  const inherited = editable && scope !== "global" ? file.global[id] : undefined;
  const defaultText = section.defaultText ?? "";
  const effective = own ?? inherited ?? defaultText;
  const [draft, setDraft] = useState(effective);
  // The full prompt text is long; each section opens on request instead of printing it inline.
  const [open, setOpen] = useState(false);
  useEffect(() => setDraft(effective), [effective]);
  const shown = open || draft !== effective;
  const diff = useMemo(() => (draft === defaultText ? [] : diffLines(defaultText, draft)), [defaultText, draft]);
  const state = section.locked
    ? "Locked"
    : own !== undefined
      ? own === ""
        ? "Removed here"
        : "Overridden here"
      : inherited !== undefined
        ? "Overridden for all tasks"
        : "Default";

  return (
    <div className="space-y-2 border-b border-border p-4 last:border-b-0" data-testid={`prompt-section-${id}`}>
      <div className="flex flex-wrap items-center gap-2">
        {section.locked ? <LockIcon className="size-3.5 text-muted-foreground" aria-hidden="true" /> : null}
        <span className="font-medium text-ui-base">{section.label}</span>
        <span className="text-ui-xs text-muted-foreground">
          {section.promptSizes.map((size) => size[0]!.toUpperCase() + size.slice(1)).join(", ")}
          {section.desktopOnly ? " · desktop" : ""}
        </span>
        <span className="rounded-full border border-border px-2 text-ui-xs" data-testid="prompt-section-state">
          {state}
        </span>
        {editable ? (
          <Button
            variant="outline"
            size="sm"
            className="ml-auto"
            aria-expanded={shown}
            aria-label={`${shown ? "Hide" : "Edit"} ${section.label}`}
            // Unsaved changes stay visible until they are saved or reset.
            disabled={draft !== effective}
            onClick={() => setOpen((current) => !current)}
          >
            {shown ? "Hide" : "Edit"}
          </Button>
        ) : null}
      </div>
      <p className="text-ui-sm text-muted-foreground">{section.description}</p>
      {section.locked ? (
        <p className="text-ui-sm text-muted-foreground">Locked: carries safety and permission rules and is always sent.</p>
      ) : !shown ? null : (
        <>
          <Textarea
            aria-label={`${section.label} text`}
            rows={Math.min(14, Math.max(3, draft.split("\n").length + 1))}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          {diff.length > 0 ? (
            <details className="text-ui-xs">
              <summary className="cursor-pointer text-muted-foreground">Difference from the default</summary>
              <pre className="mt-1 max-h-64 overflow-auto rounded-md bg-muted p-2 font-mono">
                {diff.map((line, index) => (
                  <div
                    key={index}
                    className={line.kind === "added" ? "text-success" : line.kind === "removed" ? "text-destructive" : ""}
                  >
                    {line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  "}
                    {line.text}
                  </div>
                ))}
              </pre>
            </details>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={draft === effective} onClick={() => void onSave(id, draft)}>
              Save
            </Button>
            <Button variant="outline" size="sm" disabled={own === undefined} onClick={() => void onSave(id, null)}>
              Reset to default
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={own === ""}
              title="The model will not receive this section."
              onClick={() => void onSave(id, "")}
            >
              Remove section
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

export function PromptTemplatesSettings() {
  const service = useOptionalServices()?.agentCustomizationService ?? null;
  const [file, setFile] = useState<PromptTemplatesFile | null>(null);
  const [path, setPath] = useState("");
  const [scope, setScope] = useState("global");
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    if (!service) return;
    service.getPromptTemplates().then(
      (result) => {
        setFile(result.file);
        setPath(result.path);
      },
      (cause: unknown) => setError(getErrorMessage(cause)),
    );
  }, [service]);
  useEffect(load, [load]);

  const save = async (sectionId: string, text: string | null) => {
    if (!service) return;
    try {
      const result = await service.savePromptTemplate({ scope, sectionId, text });
      setFile(result.file);
      invalidateLocalDraftRuntimes();
      toast(text === null ? "Reset to the default." : "Prompt section saved.");
    } catch (cause) {
      toast(getErrorMessage(cause), { variant: "warning" });
    }
  };

  return (
    <SettingsSubsection
      title="Prompt templates"
      description="View and override parts of the system prompt Orvlet sends to its agent. Changes apply to new tasks and tasks opened after saving. Sections with safety and permission rules are locked."
    >
      <div data-testid="settings-prompt-templates">
        {!service ? <p className="p-4 text-ui-sm text-muted-foreground">Prompt templates are not available on this host.</p> : null}
        {error ? <p className="p-4 text-ui-sm text-warning">The prompt templates could not be read: {error}</p> : null}
        {file ? (
          <>
            <div className="flex flex-wrap items-center gap-2 border-b border-border p-4">
              <div className="flex items-center gap-2 text-ui-base">
                <span>Scope</span>
                <Select value={scope} onValueChange={setScope}>
                  <SelectTrigger className="min-w-40 justify-between" aria-label="Prompt template scope">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SCOPES.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                    {Object.keys(file.profiles)
                      .filter((key) => key.startsWith("custom:"))
                      .map((key) => (
                        <SelectItem key={key} value={key}>
                          {key.slice("custom:".length)}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
              <span className="break-all text-ui-xs text-muted-foreground">{path}</span>
            </div>
            {PROMPT_TEMPLATE_SECTIONS.map((section) => (
              <SectionEditor key={`${scope}:${section.id}`} section={section} scope={scope} file={file} onSave={save} />
            ))}
            <div className="grid gap-1 p-4 text-ui-sm text-muted-foreground" data-testid="prompt-template-variables">
              <p>
                Variables in an override are filled in when a task starts:{" "}
                {PROMPT_TEMPLATE_BUILTIN_VARIABLES.map((variable, index) => (
                  <span key={variable.name}>
                    {index > 0 ? ", " : ""}
                    <code className="font-mono">{`{{${variable.name}}}`}</code> ({variable.description.toLowerCase()})
                  </span>
                ))}
                .
              </p>
              <p>
                <code className="font-mono">{"{{var.<name>}}"}</code> reads the project&apos;s{" "}
                <code className="font-mono">.orvlet/prompt-variables.json</code> in trusted folders only. Unknown
                variables stay as written.
              </p>
            </div>
          </>
        ) : null}
      </div>
    </SettingsSubsection>
  );
}
