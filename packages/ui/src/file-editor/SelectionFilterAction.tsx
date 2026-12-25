import { flushSync } from "react-dom";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type RefObject } from "react";
import type { IFileService } from "@orvlet/services";
import {
  selectionFilterResultSchema,
  type SelectionFilterOwner,
  type SelectionFilterResult,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useFileEditorDraftStore, toEditorText } from "@/lib/fileEditor.js";
import type { CodeEditorHandle } from "./CodeEditorView.js";
import {
  captureFilterSelection,
  canReplaceFilterSelection,
  isFilterConnectionCurrent,
  filterReplacementFits,
  type SelectionFilterConnection,
  type SelectionFilterDraft,
} from "./selectionFilterDraft.js";
import { SelectionFilterDialog } from "./SelectionFilterDialog.js";

type FilterService = Pick<IFileService, "runWorkspaceTextFilter" | "cancelWorkspaceTextFilter">;

export interface SelectionFilterHandle {
  open(): void;
}

export const SelectionFilterAction = forwardRef<
  SelectionFilterHandle,
  {
    fileService: FilterService;
    editorRef: RefObject<CodeEditorHandle | null>;
    /** Whether the editor has a non-empty selection. */
    hasSelection: boolean;
    draftKey: string;
    workspaceRoot: string;
    workspaceIdentity?: string;
    path: string;
    composing: boolean;
    onOpenOutput?: (output: string) => void;
    className?: string;
  }
>(function SelectionFilterAction(
  {
    fileService,
    editorRef,
    hasSelection,
    draftKey,
    workspaceRoot,
    workspaceIdentity,
    path,
    composing,
    onOpenOutput,
    className,
  },
  ref,
) {
  const draft = useFileEditorDraftStore((state) => state.drafts[draftKey]);
  const [captured, setCaptured] = useState<
    (SelectionFilterDraft & { connection: SelectionFilterConnection }) | null
  >(null);
  const [command, setCommand] = useState("");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<SelectionFilterResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const active = useRef<{ owner: SelectionFilterOwner; service: FilterService } | null>(null);
  const mounted = useRef(true);
  const generation = useRef(0);
  const target = `${draftKey}\0${workspaceIdentity?.trim() || workspaceRoot}\0${path}`;
  const latest = useRef({ target, service: fileService });
  latest.current = { target, service: fileService };

  const cancel = () => {
    const current = active.current;
    if (current) void current.service.cancelWorkspaceTextFilter?.(current.owner).catch(() => {});
  };
  const close = () => {
    cancel();
    active.current = null;
    generation.current++;
    setRunning(false);
    setCaptured(null);
    setResult(null);
    setError(null);
  };
  useEffect(() => {
    mounted.current = true;
    setCaptured(null);
    setResult(null);
    setRunning(false);
    return () => {
      mounted.current = false;
      generation.current++;
      cancel();
      active.current = null;
    };
  }, [fileService, target]);

  const open = () => {
    const editor = editorRef.current;
    if (!editor || composing) return;
    const selection = editor.getSelection();
    const snapshot = captureFilterSelection(
      useFileEditorDraftStore.getState().drafts[draftKey],
      editor.getText(),
      selection.start,
      selection.end,
    );
    if (!snapshot) return;
    setCaptured({ ...snapshot, connection: latest.current });
    setCommand("");
    setResult(null);
    setError(null);
  };
  useImperativeHandle(ref, () => ({ open }));
  const run = async () => {
    if (!captured || running || active.current) return;
    if (!isFilterConnectionCurrent(captured.connection, latest.current)) {
      setError("The workspace connection changed. Open a new filter from the current selection.");
      return;
    }
    if (!fileService.runWorkspaceTextFilter || !fileService.cancelWorkspaceTextFilter) {
      setError("This workspace Host does not support selection filters.");
      return;
    }
    const ownGeneration = ++generation.current;
    const owner: SelectionFilterOwner = {
      runId: crypto.randomUUID(),
      cancellationKey: crypto.randomUUID(),
      workspaceRoot,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    };
    active.current = { owner, service: fileService };
    setRunning(true);
    setResult(null);
    setError(null);
    try {
      const response = await fileService.runWorkspaceTextFilter({
        ...owner,
        path,
        command,
        input: captured.input,
      });
      if (
        !mounted.current ||
        ownGeneration !== generation.current ||
        latest.current.target !== target ||
        latest.current.service !== fileService
      )
        return;
      const parsed = selectionFilterResultSchema.safeParse(response);
      if (!parsed.success)
        setError("The Host returned an invalid command result. The selection was kept.");
      else setResult(parsed.data);
    } catch {
      if (mounted.current && ownGeneration === generation.current)
        setError("The command is unavailable on this workspace Host. The selection was kept.");
    } finally {
      if (mounted.current && ownGeneration === generation.current) {
        setRunning(false);
        active.current = null;
      }
    }
  };
  const sourceCurrent = Boolean(
    captured &&
    isFilterConnectionCurrent(captured.connection, latest.current) &&
    !composing &&
    canReplaceFilterSelection(captured, draft, editorRef.current?.getText() ?? ""),
  );
  const replacementFits = Boolean(
    captured && result?.status === "succeeded" && filterReplacementFits(captured, result.stdout),
  );
  const replacementBlockReason = !sourceCurrent
    ? "The source draft or connection changed. Open the output separately, or run a new filter from the current selection."
    : !replacementFits
      ? "The resulting file would exceed the editor's 2 MiB limit. Open the output separately."
      : null;
  const replace = () => {
    const editor = editorRef.current;
    if (
      !captured ||
      result?.status !== "succeeded" ||
      !editor ||
      composing ||
      !isFilterConnectionCurrent(captured.connection, latest.current) ||
      !canReplaceFilterSelection(
        captured,
        useFileEditorDraftStore.getState().drafts[draftKey],
        editor.getText(),
      )
    ) {
      setError("The source draft changed. The selection was kept.");
      return;
    }
    if (!filterReplacementFits(captured, result.stdout)) {
      setError("The resulting file would exceed the editor's 2 MiB limit. The selection was kept.");
      return;
    }
    // Remove the modal focus trap before the editor takes focus for its undoable change.
    flushSync(() => setCaptured(null));
    if (!editor.replaceRange(captured.start, captured.end, toEditorText(result.stdout))) {
      setCaptured(captured);
      setError("The editor could not make an undoable replacement. The selection was kept.");
      return;
    }
    close();
  };
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className={className}
        onClick={open}
        disabled={composing || !hasSelection}
        data-testid="file-editor-filter"
      >
        Filter selection…
      </Button>
      {captured ? (
        <SelectionFilterDialog
          input={captured.input}
          cwd={workspaceRoot}
          command={command}
          setCommand={(value) => {
            setCommand(value);
            setResult(null);
            setError(null);
          }}
          running={running}
          result={result}
          error={error}
          canReplace={sourceCurrent && replacementFits}
          replacementBlockReason={replacementBlockReason}
          canOpenOutput={Boolean(onOpenOutput)}
          onRun={() => void run()}
          onCancel={cancel}
          onReplace={replace}
          onOpenOutput={() => {
            if (
              result?.status === "succeeded" &&
              isFilterConnectionCurrent(captured.connection, latest.current)
            ) {
              onOpenOutput?.(result.stdout);
              close();
            }
          }}
          onClose={close}
        />
      ) : null}
    </>
  );
});
