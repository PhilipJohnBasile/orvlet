import { useCallback, useMemo, useState } from "react";
import type { WorkspaceFileEntry } from "@orvlet/shared";
import { DOCUMENT_COMPARISON_MAX_FILES } from "@orvlet/shared/document-comparison";

export function useDocumentComparisonFileSelection() {
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [selectedFileByPath, setSelectedFileByPath] = useState<Record<string, WorkspaceFileEntry>>(
    {},
  );
  const selectedFiles = useMemo(
    () =>
      selectedPaths
        .map((path) => selectedFileByPath[path])
        .filter((entry): entry is WorkspaceFileEntry => Boolean(entry)),
    [selectedFileByPath, selectedPaths],
  );
  const clear = useCallback(() => {
    setSelectedPaths([]);
    setSelectedFileByPath({});
  }, []);
  const toggle = useCallback((entry: WorkspaceFileEntry, checked: boolean | "indeterminate") => {
    if (checked === true) {
      setSelectedPaths((current) =>
        current.includes(entry.relativePath) || current.length >= DOCUMENT_COMPARISON_MAX_FILES
          ? current
          : [...current, entry.relativePath],
      );
      setSelectedFileByPath((previous) => ({ ...previous, [entry.relativePath]: entry }));
      return;
    }
    setSelectedPaths((current) => current.filter((path) => path !== entry.relativePath));
    setSelectedFileByPath((previous) => {
      const next = { ...previous };
      delete next[entry.relativePath];
      return next;
    });
  }, []);

  return { selectedPaths, selectedFiles, clear, toggle };
}
