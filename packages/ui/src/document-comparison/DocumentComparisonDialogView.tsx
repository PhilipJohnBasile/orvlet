import type { WorkspaceFileEntry } from "@orvlet/shared";
import {
  DOCUMENT_COMPARISON_MAX_FILES,
  DOCUMENT_COMPARISON_MIN_FILES,
  DOCUMENT_COMPARISON_TRUNCATION_NOTICE,
  type DocumentComparisonRow,
} from "@orvlet/shared/document-comparison";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import type { ConfiguredModelOption } from "@/hooks/useConfiguredModelOptions.js";

export interface DocumentComparisonDialogViewProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  onClose(): void;
  serviceAvailable: boolean | null;
  serviceUnavailableReason: "unsupported" | "disconnected";
  search: string;
  onSearchChange(value: string): void;
  fileEntries: WorkspaceFileEntry[];
  selectedPaths: string[];
  selectedFiles: WorkspaceFileEntry[];
  searchLoading: boolean;
  searchError: string;
  running: boolean;
  suggesting: boolean;
  activeFilePath: string | null;
  modelOptions: ConfiguredModelOption[];
  modelsLoading: boolean;
  selectedModel: ConfiguredModelOption | undefined;
  onModelChange(value: string): void;
  columnsInput: string;
  onColumnsChange(value: string): void;
  columnsLabel: string;
  columnsValid: boolean;
  onSuggestColumns(): void;
  onToggleFile(entry: WorkspaceFileEntry, checked: boolean | "indeterminate"): void;
  tableRows: DocumentComparisonRow[];
  outputColumns: string[];
  onRetryRow(index: number): void;
  onOpenSource?: (row: DocumentComparisonRow) => void;
  canOpenSource?: (row: DocumentComparisonRow) => boolean;
  onCompare(): void;
  onStop(): void;
  canCompare: boolean;
  hasResults: boolean;
  canExportCsv: boolean;
  canOpenArtifact: boolean;
  onExportCsv(): void;
  onCopyMarkdown(): void;
  onOpenArtifact(): void;
  canOpenSavedArtifact?: boolean;
  onOpenSavedArtifact?(): void;
}

export function DocumentComparisonDialogView(props: DocumentComparisonDialogViewProps) {
  const {
    open,
    onOpenChange,
    onClose,
    serviceAvailable,
    serviceUnavailableReason,
    search,
    onSearchChange,
    fileEntries,
    selectedPaths,
    selectedFiles,
    searchLoading,
    searchError,
    running,
    suggesting,
    activeFilePath,
    modelOptions,
    modelsLoading,
    selectedModel,
    onModelChange,
    columnsInput,
    onColumnsChange,
    columnsLabel,
    columnsValid,
    onSuggestColumns,
    onToggleFile,
    tableRows,
    outputColumns,
    onRetryRow,
    onOpenSource,
    canOpenSource,
    onCompare,
    onStop,
    canCompare,
    hasResults,
    canExportCsv,
    canOpenArtifact,
    onExportCsv,
    onCopyMarkdown,
    onOpenArtifact,
    canOpenSavedArtifact,
    onOpenSavedArtifact,
  } = props;
  const hasService = serviceAvailable === true;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[88vh] max-w-5xl overflow-auto"
        data-testid="document-comparison-dialog"
      >
        <DialogHeader>
          <DialogTitle>Compare documents</DialogTitle>
          <DialogDescription>
            Select 2–20 project files, choose comparison columns and a configured model, then
            extract one row per file.
          </DialogDescription>
        </DialogHeader>

        {serviceAvailable === null ? (
          <p role="status" className="text-ui-base text-foreground-subtle">
            Checking whether this Host supports document comparison…
          </p>
        ) : !hasService ? (
          <p role="status" className="text-ui-base text-destructive">
            {serviceUnavailableReason === "disconnected"
              ? "The workspace Host is disconnected."
              : "This Host cannot compare documents."}
          </p>
        ) : null}

        <section className="grid gap-2">
          <label htmlFor="document-comparison-search" className="font-medium">
            Project files
          </label>
          <Input
            id="document-comparison-search"
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder="Search project files"
            disabled={running || suggesting}
          />
          <p className="text-ui-sm text-foreground-subtle">
            {selectedPaths.length} selected. Choose files explicitly; secret files and files over 20
            MiB are refused.
          </p>
          <div
            className="max-h-44 overflow-auto rounded-md border border-border p-1"
            aria-label="Project file results"
          >
            {searchLoading ? (
              <p className="p-2 text-ui-sm text-foreground-subtle">Loading files…</p>
            ) : null}
            {searchError ? (
              <p role="alert" className="p-2 text-ui-sm text-destructive">
                {searchError}
              </p>
            ) : null}
            {!searchLoading && !searchError && fileEntries.length === 0 ? (
              <p className="p-2 text-ui-sm text-foreground-subtle">No project files found.</p>
            ) : null}
            {fileEntries.map((entry) => {
              const selected = selectedPaths.includes(entry.relativePath);
              const atLimit = !selected && selectedPaths.length >= DOCUMENT_COMPARISON_MAX_FILES;
              return (
                <label
                  key={entry.relativePath}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 hover:bg-hover"
                >
                  <Checkbox
                    checked={selected}
                    disabled={running || suggesting || atLimit}
                    onCheckedChange={(checked) => onToggleFile(entry, checked)}
                    aria-label={`Select ${entry.relativePath}`}
                  />
                  <span className="truncate font-mono text-ui-sm">{entry.relativePath}</span>
                </label>
              );
            })}
          </div>
          {selectedPaths.length > 0 ? (
            <div className="flex flex-wrap gap-1" aria-label="Selected documents">
              {selectedPaths.map((path) => (
                <span key={path} className="rounded bg-muted px-2 py-0.5 font-mono text-ui-xs">
                  {path}
                </span>
              ))}
            </div>
          ) : null}
        </section>

        <section className="grid gap-2 sm:grid-cols-2">
          <div className="grid gap-2">
            <label htmlFor="document-comparison-model" className="font-medium">
              Model
            </label>
            <Select
              value={selectedModel?.id ?? ""}
              onValueChange={onModelChange}
              disabled={running || suggesting || modelOptions.length === 0}
            >
              <SelectTrigger
                id="document-comparison-model"
                className="w-full"
                aria-label="Comparison model"
              >
                <SelectValue
                  placeholder={modelsLoading ? "Loading models…" : "Choose a configured model"}
                />
              </SelectTrigger>
              <SelectContent>
                {modelOptions.map((option) => (
                  <SelectItem key={option.id} value={option.id}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {modelOptions.length === 0 && !modelsLoading ? (
              <p className="text-ui-sm text-foreground-subtle">
                No model is configured for this workspace.
              </p>
            ) : null}
          </div>
          <div className="grid gap-2">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="document-comparison-columns" className="font-medium">
                Columns
              </label>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={onSuggestColumns}
                disabled={
                  !hasService ||
                  suggesting ||
                  running ||
                  !selectedModel ||
                  selectedFiles.length < DOCUMENT_COMPARISON_MIN_FILES
                }
              >
                {suggesting ? "Suggesting…" : "Suggest columns"}
              </Button>
            </div>
            <Textarea
              id="document-comparison-columns"
              value={columnsInput}
              onChange={(event) => onColumnsChange(event.target.value)}
              placeholder="Price\nTerm\nRenewal date"
              className="min-h-24"
              disabled={running || suggesting}
            />
            <p
              className={`text-ui-sm ${columnsValid ? "text-foreground-subtle" : "text-destructive"}`}
            >
              {columnsLabel}
            </p>
          </div>
        </section>

        {tableRows.length > 0 ? (
          <section className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-medium">Comparison results</h3>
              {activeFilePath ? (
                <p role="status" className="text-ui-sm text-foreground-subtle">
                  Comparing {activeFilePath}…
                </p>
              ) : null}
            </div>
            <div className="max-h-64 overflow-auto rounded-md border border-border">
              <table className="w-full border-collapse text-left text-ui-sm">
                <thead className="sticky top-0 bg-muted">
                  <tr>
                    <th className="p-2">File</th>
                    {outputColumns.map((column) => (
                      <th key={column} className="p-2">
                        {column}
                      </th>
                    ))}
                    <th className="p-2">Status</th>
                    <th className="p-2">
                      <span className="sr-only">Row actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {tableRows.map((row, index) => (
                    <tr
                      key={`${row.filePath}-${index}`}
                      className="border-t border-border align-top"
                    >
                      <td className="max-w-52 break-all p-2 font-mono">
                        {row.status === "done" && onOpenSource && canOpenSource?.(row) ? (
                          <Button type="button" variant="link" className="h-auto whitespace-normal break-all p-0 font-mono text-ui-sm"
                            aria-label={`Open source ${row.filePath}`} onClick={() => onOpenSource(row)}>
                            {row.filePath}
                          </Button>
                        ) : row.filePath}
                      </td>
                      {outputColumns.map((column, columnIndex) => (
                        <td
                          key={`${column}-${columnIndex}`}
                          className="min-w-32 whitespace-pre-wrap p-2"
                        >
                          {row.values[columnIndex] ?? ""}
                        </td>
                      ))}
                      <td className="p-2">
                        {row.status === "error" ? (
                          <span className="text-destructive">{row.error ?? "Failed"}</span>
                        ) : row.status === "done" ? (
                          row.truncated ? (
                            DOCUMENT_COMPARISON_TRUNCATION_NOTICE
                          ) : (
                            "Complete"
                          )
                        ) : activeFilePath === row.filePath ? (
                          "Running…"
                        ) : (
                          "Pending"
                        )}
                      </td>
                      <td className="p-2">
                        {row.status === "error" ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={() => onRetryRow(index)}
                            disabled={running || !selectedModel || outputColumns.length === 0}
                          >
                            Retry
                          </Button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}

        <DialogFooter className="flex-wrap sm:justify-between">
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" onClick={onOpenSavedArtifact} disabled={!canOpenSavedArtifact || running}>Open saved comparison…</Button>
            {running ? (
              <Button type="button" variant="secondary" onClick={onStop}>
                Stop
              </Button>
            ) : (
              <Button type="button" onClick={onCompare} disabled={!canCompare}>
                Compare
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              onClick={onExportCsv}
              disabled={!canExportCsv || !hasResults || running}
            >
              Export CSV…
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={onCopyMarkdown}
              disabled={!hasResults}
            >
              Copy as Markdown
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={onOpenArtifact}
              disabled={!canOpenArtifact || !hasResults || running}
            >
              Open as artifact
            </Button>
          </div>
          <Button type="button" variant="ghost" onClick={onClose}>
            {running ? "Close" : "Done"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
