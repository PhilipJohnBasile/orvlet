/** Engine template drafts and previews stay out of logs. */
import { useEffect, useRef, useState } from "react";
import type { OrvletEngineModel } from "@orvlet/shared";
import type {
  OrvletChatTemplateAction,
  OrvletChatTemplatePreview,
  OrvletChatTemplateView,
} from "@orvlet/shared/orvlet-engine-templates";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useServices } from "@/hooks/useServices.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { chatTemplateDraft, chatTemplateEdit } from "./chatTemplateEditorModel.js";

export function ChatTemplateEditor({
  model,
  onClose,
  onChanged,
}: {
  model: OrvletEngineModel;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { providerSettingsService } = useServices();
  const [view, setView] = useState<OrvletChatTemplateView | null>(null);
  const [draft, setDraft] = useState({ default: "", tool_use: "" });
  const [preview, setPreview] = useState<OrvletChatTemplatePreview | null>(null);
  const [busy, setBusy] = useState<OrvletChatTemplateAction | null>("read");
  const [error, setError] = useState<string | null>(null);
  const epoch = useRef(0);
  useEffect(() => {
    const current = ++epoch.current;
    void providerSettingsService
      .orvletEngineChatTemplate("read", model.id)
      .then((result) => {
        if (epoch.current !== current || !("model" in result)) return;
        setView(result);
        setDraft(chatTemplateDraft(result));
        setBusy(null);
      })
      .catch((reason: unknown) => {
        if (epoch.current === current) {
          setError(describe(reason));
          setBusy(null);
        }
      });
    return () => {
      ++epoch.current;
    };
  }, [model.id, providerSettingsService]);

  const edit = view ? chatTemplateEdit(view, draft) : null;
  const run = async (action: OrvletChatTemplateAction) => {
    if (busy !== null) return;
    const current = ++epoch.current;
    setBusy(action);
    setError(null);
    try {
      if ((action === "save" || action === "preview") && !edit?.success)
        throw new Error("Enter a template within the displayed size limits.");
      const input =
        action === "reset" && view
          ? {
              expectedRevision: view.revision,
              baseFingerprint: view.baseFingerprint,
              overrides: {},
            }
          : edit?.success
            ? edit.data
            : undefined;
      const result = await providerSettingsService.orvletEngineChatTemplate(
        action,
        model.id,
        input,
      );
      if (epoch.current !== current) return;
      if ("checks" in result) setPreview(result);
      else {
        setView(result);
        // Refresh advances the conflict baseline while preserving unsaved edits.
        if (action !== "read" || view === null) {
          setDraft(chatTemplateDraft(result));
          setPreview(null);
        }
        onChanged();
      }
    } catch (reason) {
      if (epoch.current === current) setError(describe(reason));
    } finally {
      if (epoch.current === current) setBusy(null);
    }
  };
  const change = (key: "default" | "tool_use", value: string) => {
    setDraft((previous) => ({ ...previous, [key]: value }));
    setPreview(null);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="max-h-[90vh] max-w-3xl overflow-y-auto"
        data-testid="chat-template-editor"
      >
        <DialogTitle>Edit chat template · {model.name}</DialogTitle>
        <DialogDescription>
          Local Jinja overrides for the Orvlet Engine. Model files are preserved. Save validates
          synthetic messages in an isolated helper; reload applies a saved revision to a loaded
          model.
        </DialogDescription>
        {view ? (
          <div className="space-y-3">
            <p className="text-ui-sm text-foreground-subtle" role="status">
              Revision {view.revision} ·{" "}
              {view.requiresReload
                ? "Saved changes need a model reload."
                : view.activeDigest
                  ? "The saved template is active."
                  : "Applies when this model is loaded."}
            </p>
            {view.baseChanged ? (
              <p className="text-ui-sm text-destructive">
                The installed tokenizer changed. Validate and save again, or reset to the installed
                template.
              </p>
            ) : null}
            <label className="block space-y-1 text-ui-sm">
              <span>Default template</span>
              <Textarea
                aria-label="Default chat template"
                value={draft.default}
                onChange={(event) => change("default", event.target.value)}
                disabled={busy !== null}
                rows={14}
                className="font-mono text-ui-sm"
                spellCheck={false}
              />
            </label>
            <details>
              <summary className="cursor-pointer text-ui-sm">Tool-use template variant</summary>
              <p className="my-2 text-ui-xs text-foreground-subtle">
                An empty variant uses the installed tool-use template, or the default template when
                none is installed.
              </p>
              <Textarea
                aria-label="Tool-use chat template"
                value={draft.tool_use}
                onChange={(event) => change("tool_use", event.target.value)}
                disabled={busy !== null}
                rows={10}
                className="font-mono text-ui-sm"
                spellCheck={false}
              />
            </details>
            <p className="text-ui-xs text-foreground-subtle">
              Maximum 32 KiB per template and 48,000 bytes for the encoded edit. Keep the model's
              special-token, reasoning and tool-call conventions.
            </p>
            {edit && !edit.success ? (
              <p role="alert" className="text-ui-sm text-destructive">
                {edit.error.issues[0]?.message}
              </p>
            ) : null}
            {preview ? (
              <section className="space-y-2" aria-label="Template preview">
                <p className="text-ui-sm">
                  Validated {preview.checks.length} examples. Preview: {preview.tokens} tokens.
                </p>
                {preview.controlTokenGuardWarning ? (
                  <p role="alert" className="text-ui-xs text-amber-600 dark:text-amber-400" data-testid="chat-template-guard-warning">
                    Control-token guard warning: {preview.controlTokenGuardWarning}
                  </p>
                ) : null}
                <ul className="text-ui-xs text-foreground-subtle">
                  {preview.checks.map((check) => (
                    <li key={check.name}>
                      {check.name}: {check.tokens} tokens
                    </li>
                  ))}
                </ul>
                <pre className="max-h-52 overflow-auto whitespace-pre-wrap rounded border border-border p-3 font-mono text-ui-sm">
                  {preview.prompt}
                </pre>
              </section>
            ) : null}
          </div>
        ) : (
          <p className="text-ui-sm">
            {busy ? "Reading the installed template…" : "The template could not be read."}
          </p>
        )}
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => void run("read")} disabled={busy !== null}>
            Refresh
          </Button>
          <Button
            variant="outline"
            onClick={() => void run("reset")}
            disabled={busy !== null || !view}
          >
            Reset to installed
          </Button>
          <Button
            variant="outline"
            onClick={() => void run("preview")}
            disabled={busy !== null || !edit?.success}
          >
            Validate and preview
          </Button>
          <Button onClick={() => void run("save")} disabled={busy !== null || !edit?.success}>
            Save
          </Button>
          {view?.requiresReload ? (
            <Button variant="outline" onClick={() => void run("reload")} disabled={busy !== null}>
              Reload model
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
        {busy && busy !== "read" ? (
          <p role="status" className="text-ui-sm">
            {busy === "reload"
              ? "Reloading the model…"
              : busy === "reset"
                ? "Resetting the override…"
                : "Validating the template…"}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
