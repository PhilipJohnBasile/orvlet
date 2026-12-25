// Inline prompt editing (specs/inline-prompt-editing.md): Edit with model on the editor's selection.
// The panel holds the captured selection and the proposal only while it is open; the draft store
// and the editor stay the owners of the text.
import { flushSync } from "react-dom";
import { forwardRef, useImperativeHandle, useRef, useState, type RefObject } from "react";
import { SparklesIcon } from "lucide-react";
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
import { cn } from "@/components/lib/utils.js";
import { isSecretFilePath } from "@orvlet/shared";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { useFileEditorDraftStore, toEditorText } from "@/lib/fileEditor.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import type { CodeEditorHandle } from "./CodeEditorView.js";
import {
  canReplaceFilterSelection,
  captureFilterSelection,
  filterReplacementFits,
  type SelectionFilterDraft,
} from "./selectionFilterDraft.js";
import {
  buildInlineEditMessages,
  extractInlineEditReplacement,
  inlineEditDiff,
  inlineEditRange,
  inlineEditProposalRange,
} from "./inlinePromptEdit.js";

export type InlineEditGenerate = (
  messages: { role: "system" | "user"; content: string }[],
  signal: AbortSignal,
  /** Each piece of the reply as the model writes it. */
  onDelta: (delta: string) => void,
) => Promise<string>;

export interface InlinePromptEditHandle {
  /** Opens the panel for the current selection (⌘K). */
  open(): void;
  review(edit: { original: string; replacement: string; isCurrent: () => boolean }): void;
}

export const InlinePromptEditAction = forwardRef<
  InlinePromptEditHandle,
  {
    editorRef: RefObject<CodeEditorHandle | null>;
    draftKey: string;
    path: string;
    composing: boolean;
    /** Null when the workspace has no default model. */
    generate: InlineEditGenerate | null;
    modelLabel: string | null;
    className?: string;
  }
>(function InlinePromptEditAction({ editorRef, draftKey, path, composing, generate, modelLabel, className }, ref) {
  const { intl } = useOrvletIntl();
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const t = (id: string, values?: Record<string, string>) => intl.formatMessage({ id: `fileEditor.inlineEdit.${id}` }, values);
  // A file that may contain secrets (specs/inline-prompt-editing.md): sending needs an explicit yes.
  const secretFile = isSecretFilePath(path);
  const [secretConsent, setSecretConsent] = useState(false);
  const [captured, setCaptured] = useState<SelectionFilterDraft | null>(null);
  const [instruction, setInstruction] = useState("");
  const [proposal, setProposal] = useState<string | null>(null);
  const [streamed, setStreamed] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const proposalCurrentRef = useRef<(() => boolean) | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  const stop = () => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setRunning(false);
  };
  const close = () => {
    stop();
    setCaptured(null);
    setProposal(null);
    setError(null);
  };
  const open = () => {
    const editor = editorRef.current;
    if (!editor || composing) return;
    const text = editor.getText();
    const selection = editor.getSelection();
    const range = inlineEditRange(text, selection.start, selection.end);
    const snapshot = captureFilterSelection(useFileEditorDraftStore.getState().drafts[draftKey], text, range.start, range.end);
    if (!snapshot) return;
    proposalCurrentRef.current = null;
    setCaptured(snapshot);
    setInstruction("");
    setProposal(null);
    setSecretConsent(false);
    setError(
      generate
        ? null
        : modelLabel
          ? "The workspace agent service is currently unavailable. Try again once this workspace finishes connecting."
          : t("noModel"),
    );
  };
  const review: InlinePromptEditHandle["review"] = (edit) => {
    const editor = editorRef.current;
    if (!editor || composing || secretFile || !edit.isCurrent()) return;
    const text = editor.getText();
    const range = inlineEditProposalRange(text, edit.original);
    if (!range) return;
    const snapshot = captureFilterSelection(useFileEditorDraftStore.getState().drafts[draftKey], text, range.start, range.end);
    if (!snapshot || !filterReplacementFits(snapshot, edit.replacement)) return;
    stop();
    proposalCurrentRef.current = edit.isCurrent;
    setCaptured(snapshot);
    setInstruction("");
    setProposal(edit.replacement);
    setStreamed("");
    setSecretConsent(false);
    setError(null);
  };
  useImperativeHandle(ref, () => ({ open, review }));

  const run = async () => {
    if (!captured || !generate || running || !instruction.trim() || (secretFile && !secretConsent)) return;
    proposalCurrentRef.current = null;
    const controller = new AbortController();
    controllerRef.current?.abort();
    controllerRef.current = controller;
    setRunning(true);
    setError(null);
    setProposal(null);
    setStreamed("");
    try {
      const reply = await generate(
        buildInlineEditMessages({
          path,
          text: captured.draft.text,
          start: captured.start,
          end: captured.end,
          instruction,
        }),
        controller.signal,
        (delta) => {
          if (controllerRef.current === controller) setStreamed((current) => current + delta);
        },
      );
      if (controllerRef.current !== controller) return;
      const replacement = extractInlineEditReplacement(reply);
      if (!replacement.trim()) setError(t("emptyReply"));
      else setProposal(replacement);
    } catch (caught) {
      if (controllerRef.current !== controller || controller.signal.aborted) return;
      setError(t("requestFailed", { error: caught instanceof Error ? caught.message : String(caught) }));
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setRunning(false);
      }
    }
  };

  const accept = () => {
    const editor = editorRef.current;
    if (!captured || proposal === null || !editor || composing) return;
    if ((proposalCurrentRef.current && !proposalCurrentRef.current()) || !canReplaceFilterSelection(captured, useFileEditorDraftStore.getState().drafts[draftKey], editor.getText())) {
      setError(t("fileChanged"));
      return;
    }
    if (!filterReplacementFits(captured, proposal)) {
      setError(t("tooLarge"));
      return;
    }
    // Remove the modal focus trap before the editor takes focus for its undoable change.
    flushSync(() => setCaptured(null));
    if (!editor.replaceRange(captured.start, captured.end, toEditorText(proposal))) {
      setCaptured(captured);
      setError(t("replaceFailed"));
      return;
    }
    close();
  };

  const diff = captured && proposal !== null ? inlineEditDiff(captured.input, proposal) : [];
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className={className}
        onClick={open}
        disabled={composing}
        title={t("buttonTitle")}
        data-testid="file-editor-inline-edit"
      >
        <SparklesIcon aria-hidden="true" />
        {t("button")}
      </Button>
      {captured ? (
        <Dialog open onOpenChange={(next) => (next ? undefined : close())}>
          <DialogContent className="max-w-2xl" data-testid="inline-edit-panel">
            <DialogHeader>
              <DialogTitle>{t("title")}</DialogTitle>
              <DialogDescription>{modelLabel ? t("description", { model: modelLabel }) : t("noDefaultModel")}</DialogDescription>
            </DialogHeader>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void run();
              }}
            >
              <Input
                autoFocus
                aria-label={t("instruction")}
                data-testid="inline-edit-instruction"
                value={instruction}
                placeholder={t("placeholder")}
                disabled={running || !generate}
                onChange={(event) => {
                  setInstruction(event.target.value);
                  setError(null);
                }}
              />
            </form>
            {secretFile ? (
              <label className="flex items-start gap-2 text-ui-sm text-foreground" data-testid="inline-edit-secret-warning">
                <input
                  type="checkbox"
                  checked={secretConsent}
                  data-testid="inline-edit-secret-consent"
                  onChange={(event) => setSecretConsent(event.target.checked)}
                />
                <span>{t("secretWarning", { model: modelLabel ?? "" })}</span>
              </label>
            ) : null}
            {running ? <p className="text-ui-sm text-foreground-subtle">{t("generating")}</p> : null}
            {running && streamed ? (
              <pre
                className="max-h-80 overflow-auto rounded-md border border-border bg-card p-2 font-mono text-ui-sm text-foreground-subtle"
                data-testid="inline-edit-streaming"
              >
                {streamed}
              </pre>
            ) : null}
            {error ? (
              <p className="text-ui-sm text-destructive" role="alert" data-testid="inline-edit-error">
                {error}
              </p>
            ) : null}
            {proposal !== null ? (
              <pre
                className="max-h-80 overflow-auto rounded-md border border-border bg-card p-2 font-mono text-ui-sm"
                data-testid="inline-edit-diff"
              >
                {diff.map((line, index) => (
                  <div
                    key={index}
                    data-kind={line.kind}
                    className={cn(
                      line.kind === "add" && "bg-diff-added text-diff-added-foreground",
                      line.kind === "remove" && "bg-diff-removed text-diff-removed-foreground",
                      line.kind === "context" && "text-foreground-subtle",
                    )}
                  >
                    {line.kind === "add" ? "+ " : line.kind === "remove" ? "- " : "  "}
                    {line.text}
                  </div>
                ))}
              </pre>
            ) : null}
            <DialogFooter>
              {!generate && !modelLabel ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    close();
                    setPendingSettingsSectionIntent("modelProvider", { modelProviderId: "__add__" });
                    openSettingsTab?.();
                  }}
                  data-testid="inline-edit-choose-model"
                >
                  Choose a model
                </Button>
              ) : null}
              {running ? (
                <Button type="button" variant="ghost" onClick={stop} data-testid="inline-edit-stop">
                  {t("stop")}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant={proposal === null ? "default" : "ghost"}
                  onClick={() => void run()}
                  disabled={!generate || !instruction.trim() || (secretFile && !secretConsent)}
                  data-testid="inline-edit-generate"
                >
                  {proposal === null ? t("generate") : t("generateAgain")}
                </Button>
              )}
              <Button type="button" variant="ghost" onClick={close} data-testid="inline-edit-reject">
                {t("reject")}
              </Button>
              <Button
                type="button"
                onClick={accept}
                disabled={proposal === null || running}
                data-testid="inline-edit-accept"
              >
                {t("accept")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
});
