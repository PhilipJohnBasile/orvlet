import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ModelSelection, WorkspaceFileEntry } from "@orvlet/shared";
import {
  DOCUMENT_COMPARISON_MAX_COLUMNS,
  DOCUMENT_COMPARISON_MIN_FILES,
  documentComparisonColumnsSchema,
  parseDocumentComparisonColumns,
  type DocumentComparisonRow,
} from "@orvlet/shared/document-comparison";
import type { FileCodeViewerSource } from "@/lib/codeViewer.js";
import { comparisonSourceTarget } from "@/document-comparison/documentComparisonSource.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { toast } from "@/components/ui/toast.js";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { DocumentComparisonDialogView } from "@/document-comparison/DocumentComparisonDialogView.js";
import {
  documentComparisonErrorMessage,
  documentComparisonOperationId,
} from "@/document-comparison/documentComparisonUiUtils.js";
import { useDocumentComparisonActions } from "@/document-comparison/useDocumentComparisonActions.js";
import { useDocumentComparisonFileSelection } from "@/document-comparison/useDocumentComparisonFileSelection.js";
import { useConfiguredModelOptions } from "@/hooks/useConfiguredModelOptions.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { isRemoteWorkspaceDisconnectedError } from "@/lib/remoteWorkspaceServiceError.js";
import type { IDocumentComparisonService } from "@orvlet/services";

interface DocumentComparisonDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  taskId: string | null;
  onOpenSource?: (source: FileCodeViewerSource) => void;
}

type ActiveOperation = {
  operationId: string;
  filePath: string;
  service: IDocumentComparisonService;
  target: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string };
};

export function DocumentComparisonDialog({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  taskId,
  onOpenSource,
}: DocumentComparisonDialogProps) {
  const services = useWorkspaceServices(workspacePath, remoteSessionId, workspaceIdentity);
  const platform = useOptionalPlatform();
  const artifactOpener = useArtifactOpener();
  const { options: modelOptions, loading: modelsLoading } = useConfiguredModelOptions(
    workspacePath,
    remoteSessionId,
    workspaceIdentity,
  );
  const [search, setSearch] = useState("");
  const [fileEntries, setFileEntries] = useState<WorkspaceFileEntry[]>([]);
  const {
    selectedPaths,
    selectedFiles,
    clear: clearSelection,
    toggle: toggleSelectedFile,
  } = useDocumentComparisonFileSelection();
  const [columnsInput, setColumnsInput] = useState("");
  const [resultColumns, setResultColumns] = useState<string[]>([]);
  const [modelId, setModelId] = useState("");
  const [rows, setRows] = useState<DocumentComparisonRow[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [running, setRunning] = useState(false);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [searchError, setSearchError] = useState("");
  const [serviceAvailable, setServiceAvailable] = useState<boolean | null>(null);
  const [serviceUnavailableReason, setServiceUnavailableReason] = useState<
    "unsupported" | "disconnected"
  >("unsupported");
  const stopRequested = useRef(false);
  const runGeneration = useRef(0);
  const suggestionGeneration = useRef(0);
  const activeOperation = useRef<ActiveOperation | null>(null);
  const target = useMemo(
    () => ({
      workspacePath,
      ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
    }),
    [remoteSessionId, workspaceIdentity, workspacePath],
  );
  const selectedModel = modelOptions.find((option) => option.id === modelId) ?? modelOptions[0];
  const columns = useMemo(() => parseDocumentComparisonColumns(columnsInput), [columnsInput]);
  const validColumns = documentComparisonColumnsSchema.safeParse(columns);
  const hasService = serviceAvailable === true;

  useEffect(() => {
    if (!open) return;
    const service = services.documentComparisonService;
    if (!service) {
      setServiceAvailable(false);
      setServiceUnavailableReason("unsupported");
      return;
    }
    let current = true;
    setServiceAvailable(null);
    setServiceUnavailableReason("unsupported");
    void service
      .getAvailability()
      .then((result) => {
        if (current) setServiceAvailable(result.available);
      })
      .catch((error: unknown) => {
        if (!current) return;
        setServiceAvailable(false);
        if (isRemoteWorkspaceDisconnectedError(error)) {
          setServiceUnavailableReason("disconnected");
        }
      });
    return () => {
      current = false;
    };
  }, [open, services.documentComparisonService, target]);

  useEffect(() => {
    if (!open || !workspacePath) return;
    let current = true;
    const timer = window.setTimeout(() => {
      setSearchLoading(true);
      setSearchError("");
      void services.fileService
        .searchWorkspaceFiles({
          rootPath: workspacePath,
          ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
          query: search,
          limit: 80,
        })
        .then((entries) => {
          if (current) setFileEntries(entries.filter((entry) => entry.type === "file"));
        })
        .catch(() => {
          if (current) setSearchError("Project files could not be loaded.");
        })
        .finally(() => {
          if (current) setSearchLoading(false);
        });
    }, 140);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [open, search, services.fileService, workspaceIdentity, workspacePath]);

  useEffect(() => {
    if (!modelId && modelOptions[0]) setModelId(modelOptions[0].id);
  }, [modelId, modelOptions]);

  const cancelActive = useCallback(() => {
    stopRequested.current = true;
    const active = activeOperation.current;
    if (!active) return;
    void active.service
      .cancel({ ...active.target, operationId: active.operationId })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    runGeneration.current += 1;
    suggestionGeneration.current += 1;
    cancelActive();
    setRunning(false);
    setSuggesting(false);
    setActiveFilePath(null);
    setRows([]);
    clearSelection();
    setColumnsInput("");
    setResultColumns([]);
    setSearch("");
  }, [cancelActive, clearSelection, remoteSessionId, workspaceIdentity, workspacePath]);

  const changeOpen = (nextOpen: boolean) => {
    if (!nextOpen && running) cancelActive();
    onOpenChange(nextOpen);
  };

  const extractOne = useCallback(
    async (params: {
      filePath: string;
      columns: string[];
      selection: ModelSelection;
    }): Promise<DocumentComparisonRow> => {
      const id = documentComparisonOperationId();
      const service = services.documentComparisonService;
      if (!service) throw new Error("This Host cannot compare documents.");
      activeOperation.current = { operationId: id, filePath: params.filePath, service, target };
      setActiveFilePath(params.filePath);
      try {
        const result = await service.extractRow({
          ...target,
          filePath: params.filePath,
          columns: params.columns,
          selection: params.selection,
          operationId: id,
        });
        return {
          filePath: result.filePath,
          status: "done",
          values: result.values,
          ...(result.truncated ? { truncated: true } : {}),
        };
      } catch (error) {
        return {
          filePath: params.filePath,
          status: "error",
          values: params.columns.map(() => ""),
          error: documentComparisonErrorMessage(error),
        };
      } finally {
        if (activeOperation.current?.operationId === id) {
          activeOperation.current = null;
          setActiveFilePath(null);
        }
      }
    },
    [services.documentComparisonService, target],
  );

  const compare = async () => {
    if (
      running ||
      !selectedModel ||
      !validColumns.success ||
      selectedFiles.length < DOCUMENT_COMPARISON_MIN_FILES
    )
      return;
    const inputFiles = selectedFiles.map((file) => file.relativePath);
    const compareColumns = [...validColumns.data];
    const selection = selectedModel.selection;
    stopRequested.current = false;
    const generation = ++runGeneration.current;
    setRunning(true);
    setResultColumns(compareColumns);
    const initialRows: DocumentComparisonRow[] = selectedFiles.map((file) => ({
      filePath: file.relativePath,
      status: "pending",
      values: compareColumns.map(() => ""),
    }));
    setRows(initialRows);
    try {
      for (let index = 0; index < inputFiles.length; index += 1) {
        if (stopRequested.current || generation !== runGeneration.current) break;
        const filePath = inputFiles[index]!;
        const result = await extractOne({ filePath, columns: compareColumns, selection });
        if (generation !== runGeneration.current) return;
        if (stopRequested.current && result.status === "error") break;
        setRows((current) => current.map((row, rowIndex) => (rowIndex === index ? result : row)));
      }
    } finally {
      if (generation === runGeneration.current) setRunning(false);
    }
  };

  const retryRow = async (index: number) => {
    const previous = rows[index];
    if (running || !previous || !selectedModel || resultColumns.length === 0) return;
    stopRequested.current = false;
    const generation = ++runGeneration.current;
    setRunning(true);
    const selection = selectedModel.selection;
    const compareColumns = [...resultColumns];
    setRows((current) =>
      current.map((row, rowIndex) =>
        rowIndex === index ? { ...row, status: "pending", error: undefined } : row,
      ),
    );
    try {
      const result = await extractOne({
        filePath: previous.filePath,
        columns: compareColumns,
        selection,
      });
      if (generation !== runGeneration.current) return;
      if (!(stopRequested.current && result.status === "error")) {
        setRows((current) => current.map((row, rowIndex) => (rowIndex === index ? result : row)));
      }
    } finally {
      if (generation === runGeneration.current) setRunning(false);
    }
  };

  const suggestColumns = async () => {
    if (
      !hasService ||
      !services.documentComparisonService ||
      !selectedModel ||
      selectedFiles.length < DOCUMENT_COMPARISON_MIN_FILES
    )
      return;
    const generation = ++suggestionGeneration.current;
    setSuggesting(true);
    try {
      const suggestions = await services.documentComparisonService.suggestColumns({
        ...target,
        files: selectedFiles.map((file) => file.relativePath),
        selection: selectedModel.selection,
      });
      if (generation !== suggestionGeneration.current) return;
      setColumnsInput(suggestions.join("\n"));
      toast("Suggested comparison columns.");
    } catch (error) {
      toast(documentComparisonErrorMessage(error), { variant: "warning" });
    } finally {
      if (generation === suggestionGeneration.current) setSuggesting(false);
    }
  };

  const { exportCsv, copyMarkdown, openArtifact, openSavedArtifact } = useDocumentComparisonActions({
    columns: resultColumns,
    rows,
    platform,
    service: services.documentComparisonService,
    target,
    taskId,
    artifactOpener,
  });

  const toggleFile = (entry: WorkspaceFileEntry, checked: boolean | "indeterminate") => {
    setRows([]);
    setResultColumns([]);
    toggleSelectedFile(entry, checked);
  };

  const columnsLabel = validColumns.success
    ? `${columns.length} column${columns.length === 1 ? "" : "s"}`
    : columns.length > DOCUMENT_COMPARISON_MAX_COLUMNS
      ? `Use no more than ${DOCUMENT_COMPARISON_MAX_COLUMNS} columns.`
      : "Enter 1–12 distinct column names, one per line or separated by commas.";
  const outputColumns = rows.length > 0 ? resultColumns : columns;
  const tableRows =
    rows.length > 0
      ? rows
      : selectedFiles.map((file) => ({
          filePath: file.relativePath,
          status: "pending" as const,
          values: outputColumns.map(() => ""),
        }));

  const canCompare =
    hasService &&
    Boolean(selectedModel) &&
    validColumns.success &&
    selectedFiles.length >= DOCUMENT_COMPARISON_MIN_FILES;
  const canOpenArtifact = Boolean(artifactOpener?.available && taskId && hasService);

  return (
    <DocumentComparisonDialogView
      open={open}
      onOpenChange={changeOpen}
      onClose={() => changeOpen(false)}
      serviceAvailable={serviceAvailable}
      serviceUnavailableReason={serviceUnavailableReason}
      search={search}
      onSearchChange={setSearch}
      fileEntries={fileEntries}
      selectedPaths={selectedPaths}
      selectedFiles={selectedFiles}
      searchLoading={searchLoading}
      searchError={searchError}
      running={running}
      suggesting={suggesting}
      activeFilePath={activeFilePath}
      modelOptions={modelOptions}
      modelsLoading={modelsLoading}
      selectedModel={selectedModel}
      onModelChange={(value) => {
        setModelId(value);
        setRows([]);
        setResultColumns([]);
      }}
      columnsInput={columnsInput}
      onColumnsChange={setColumnsInput}
      columnsLabel={columnsLabel}
      columnsValid={validColumns.success}
      onSuggestColumns={() => void suggestColumns()}
      onToggleFile={toggleFile}
      tableRows={tableRows}
      outputColumns={outputColumns}
      canOpenSource={(row) => Boolean(onOpenSource && comparisonSourceTarget(row, selectedFiles, target))}
      onOpenSource={onOpenSource ? (row) => {
        const source = comparisonSourceTarget(row, selectedFiles, target);
        if (source) onOpenSource(source);
      } : undefined}
      onRetryRow={(index) => void retryRow(index)}
      onCompare={() => void compare()}
      onStop={cancelActive}
      canCompare={canCompare}
      hasResults={rows.length > 0}
      canExportCsv={Boolean(platform?.saveFile)}
      canOpenArtifact={canOpenArtifact}
      onExportCsv={exportCsv}
      onCopyMarkdown={copyMarkdown}
      onOpenArtifact={openArtifact}
      canOpenSavedArtifact={Boolean(platform && artifactOpener?.available && taskId && isLocalAuthoringTarget(target))}
      onOpenSavedArtifact={openSavedArtifact}
    />
  );
}
