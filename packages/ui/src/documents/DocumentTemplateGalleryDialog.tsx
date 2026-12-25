// New document from template (specs/document-template-gallery.md): pick a built-in or saved
// template, name the file, describe the topic, and start a task whose first message asks the agent
// to create the file with CreateDocument. Your own templates are saved in settings.
import { useMemo, useState } from "react";
import {
  DOCUMENT_TEMPLATE_FORMATS,
  DOCUMENT_TEMPLATE_FORMAT_LABELS,
  DOCUMENT_TEMPLATE_INSTRUCTIONS_MAX,
  DOCUMENT_TEMPLATE_TITLE_MAX,
  MAX_CUSTOM_DOCUMENT_TEMPLATES,
  buildDocumentTemplatePrompt,
  customDocumentTemplatesSchema,
  defaultTemplateFileName,
  listDocumentTemplates,
  newCustomTemplateId,
  normalizeTemplateFileName,
  type CustomDocumentTemplate,
  type DocumentTemplate,
  type DocumentTemplateFormat,
} from "@orvlet/shared/document-templates";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";

export const TID_TEMPLATE_GALLERY = "document-template-gallery";

type Mode = { kind: "pick" } | { kind: "new-template" };

export function DocumentTemplateGalleryDialog({
  onClose,
  onStart,
}: {
  onClose: () => void;
  /** Starts a new task in the current project with this first message. */
  onStart: (prompt: string) => void;
}) {
  const { settings, update } = useSettings();
  const custom = useMemo(() => {
    const parsed = customDocumentTemplatesSchema.safeParse(settings?.documentTemplates ?? []);
    return parsed.success ? parsed.data : [];
  }, [settings?.documentTemplates]);
  const templates = useMemo(() => listDocumentTemplates(custom), [custom]);
  const [mode, setMode] = useState<Mode>({ kind: "pick" });
  const [selectedId, setSelectedId] = useState<string>(templates[0]?.id ?? "");
  const selected: DocumentTemplate | undefined = templates.find((template) => template.id === selectedId) ?? templates[0];
  const [fileName, setFileName] = useState<string>(selected ? defaultTemplateFileName(selected) : "");
  const [topic, setTopic] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ title: string; format: DocumentTemplateFormat; instructions: string }>({
    title: "",
    format: "docx",
    instructions: "",
  });

  const select = (template: DocumentTemplate) => {
    setSelectedId(template.id);
    setFileName(defaultTemplateFileName(template));
    setProblem(null);
  };

  const start = () => {
    if (!selected) return;
    const name = normalizeTemplateFileName(fileName, selected.format);
    if (!name.ok) {
      setProblem(name.problem);
      return;
    }
    onStart(buildDocumentTemplatePrompt(selected, { fileName: name.fileName, topic }));
    onClose();
  };

  const saveCustom = async (next: CustomDocumentTemplate[]) => {
    try {
      await update({ documentTemplates: next });
    } catch (error) {
      logger.warn("[templates] saving templates failed", error);
      setProblem("The template could not be saved.");
      throw error;
    }
  };

  const createTemplate = async () => {
    const title = draft.title.trim();
    const instructions = draft.instructions.trim();
    if (!title || !instructions) {
      setProblem("Give the template a name and describe what the document contains.");
      return;
    }
    if (custom.length >= MAX_CUSTOM_DOCUMENT_TEMPLATES) {
      setProblem(`You can keep up to ${MAX_CUSTOM_DOCUMENT_TEMPLATES} templates.`);
      return;
    }
    const template: CustomDocumentTemplate = {
      id: newCustomTemplateId(title, templates),
      title: title.slice(0, DOCUMENT_TEMPLATE_TITLE_MAX),
      format: draft.format,
      instructions: instructions.slice(0, DOCUMENT_TEMPLATE_INSTRUCTIONS_MAX),
    };
    await saveCustom([...custom, template]).then(
      () => {
        setDraft({ title: "", format: "docx", instructions: "" });
        setMode({ kind: "pick" });
        setSelectedId(template.id);
        setFileName(defaultTemplateFileName(template));
        setProblem(null);
      },
      () => undefined,
    );
  };

  const deleteTemplate = async (id: string) => {
    await saveCustom(custom.filter((template) => template.id !== id)).then(
      () => {
        if (selectedId === id && templates[0]) select(templates[0]);
      },
      () => undefined,
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl" data-testid={TID_TEMPLATE_GALLERY}>
        <DialogHeader>
          <DialogTitle>{mode.kind === "pick" ? "New document from template" : "New template"}</DialogTitle>
          <DialogDescription>
            {mode.kind === "pick"
              ? "Starts a task that creates the document in this project with the CreateDocument tool. Nothing is written until the agent runs, and file writes follow your approval mode."
              : "Describe the sections and contents; the agent receives this text when you use the template."}
          </DialogDescription>
        </DialogHeader>
        {problem ? (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-ui-sm text-foreground">
            {problem}
          </div>
        ) : null}
        {mode.kind === "pick" ? (
          <div className="grid max-h-[62vh] min-w-0 grid-cols-1 gap-4 overflow-y-auto pr-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
            <ul className="min-w-0 space-y-1" aria-label="Templates">
              {templates.map((template) => (
                <li key={template.id} className="flex min-w-0 items-center gap-1">
                  <button
                    type="button"
                    aria-pressed={template.id === selected?.id}
                    data-testid={`document-template-${template.id}`}
                    onClick={() => select(template)}
                    className={`min-w-0 flex-1 rounded-md border px-3 py-2 text-left ${
                      template.id === selected?.id ? "border-brand bg-card-selected" : "border-border bg-card hover:bg-surface-hover"
                    }`}
                  >
                    <div className="truncate text-ui-base font-medium text-foreground">{template.title}</div>
                    <div className="truncate text-ui-sm text-foreground-subtle">
                      {DOCUMENT_TEMPLATE_FORMAT_LABELS[template.format]} · {template.description}
                    </div>
                  </button>
                  {!template.builtIn ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Delete template ${template.title}`}
                      onClick={() => void deleteTemplate(template.id)}
                    >
                      Delete
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
            {selected ? (
              <div className="min-w-0 space-y-3">
                <p className="text-ui-sm text-foreground-subtle">{selected.instructions}</p>
                <label className="block space-y-1">
                  <span className="text-ui-sm font-medium text-foreground">File name</span>
                  <Input
                    value={fileName}
                    onChange={(event) => setFileName(event.target.value)}
                    data-testid="document-template-file-name"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-ui-sm font-medium text-foreground">What is it about?</span>
                  <Textarea
                    value={topic}
                    rows={5}
                    placeholder="The topic, audience and facts to include. Leave empty to be asked."
                    onChange={(event) => setTopic(event.target.value)}
                    data-testid="document-template-topic"
                  />
                </label>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="min-w-0 space-y-3">
            <label className="block space-y-1">
              <span className="text-ui-sm font-medium text-foreground">Name</span>
              <Input
                value={draft.title}
                maxLength={DOCUMENT_TEMPLATE_TITLE_MAX}
                onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                data-testid="document-template-new-title"
              />
            </label>
            <div className="space-y-1">
              <span className="text-ui-sm font-medium text-foreground">Format</span>
              <Select value={draft.format} onValueChange={(value) => setDraft({ ...draft, format: value as DocumentTemplateFormat })}>
                <SelectTrigger className="w-64" aria-label="Format">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {DOCUMENT_TEMPLATE_FORMATS.map((format) => (
                    <SelectItem key={format} value={format}>
                      {DOCUMENT_TEMPLATE_FORMAT_LABELS[format]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <label className="block space-y-1">
              <span className="text-ui-sm font-medium text-foreground">Contents</span>
              <Textarea
                value={draft.instructions}
                rows={6}
                maxLength={DOCUMENT_TEMPLATE_INSTRUCTIONS_MAX}
                placeholder="For example: a weekly report with Wins, Metrics (a table), Problems and Plans for next week."
                onChange={(event) => setDraft({ ...draft, instructions: event.target.value })}
                data-testid="document-template-new-instructions"
              />
            </label>
          </div>
        )}
        <DialogFooter>
          {mode.kind === "pick" ? (
            <>
              <Button type="button" variant="ghost" onClick={() => setMode({ kind: "new-template" })}>
                New template…
              </Button>
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button type="button" onClick={start} disabled={!selected} data-testid="document-template-start">
                Create document
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" onClick={() => setMode({ kind: "pick" })}>
                Back
              </Button>
              <Button type="button" onClick={() => void createTemplate()} data-testid="document-template-save">
                Save template
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
