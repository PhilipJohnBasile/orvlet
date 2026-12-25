// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Read-only extended local file preview router for OpenDocument, RTF, EPUB, multi-IFD TIFF,
// font specimens, archives, and SQLite databases (specs/file-preview.md, row 3293).

import { useEffect, useMemo, useState } from "react";
import type { FileBinaryPreview } from "@orvlet/shared";
import type {
  ArchivePreviewBundle,
  DocumentPreviewResult,
  ExtendedFilePreviewKind,
  FontPreviewMetadata,
  TiffPreviewResult,
} from "@orvlet/shared/extended-file-preview";
import type { SqliteDatabasePreview } from "@orvlet/shared/sqlite-readonly-reader";
import { decodeExtendedPreviewInWorker } from "@/lib/extendedPreviewWorker.js";
import { decodeBase64ToArrayBuffer } from "@/lib/officeFilePreview.js";
import {
  ExtendedArchiveView,
  ExtendedDocumentView,
  ExtendedFontView,
  ExtendedSqliteView,
  ExtendedTiffView,
} from "@/previewPaneExtendedSubViews.js";

type ParsedExtendedState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "document"; result: DocumentPreviewResult }
  | { status: "tiff"; result: TiffPreviewResult }
  | { status: "font"; metadata: FontPreviewMetadata; dataBase64: string }
  | { status: "archive"; bundle: ArchivePreviewBundle }
  | { status: "sqlite"; bytes: Uint8Array; database: SqliteDatabasePreview };

export function PreviewPaneExtendedContent({
  kind,
  sourcePath,
  preview,
  loading,
  error,
  resolvedTheme,
  onOpenBrowserUrl,
}: {
  kind: ExtendedFilePreviewKind;
  sourcePath: string;
  preview: FileBinaryPreview | null;
  loading: boolean;
  error: string | null;
  resolvedTheme: "light" | "dark";
  onOpenBrowserUrl?: (url: string) => void;
}) {
  const [state, setState] = useState<ParsedExtendedState>({ status: "loading" });
  const bytes = useMemo(
    () => (preview ? new Uint8Array(decodeBase64ToArrayBuffer(preview.dataBase64)) : null),
    [preview],
  );
  const fileName = sourcePath.replace(/\\/gu, "/").split("/").at(-1) ?? sourcePath;

  useEffect(() => {
    if (loading) {
      setState({ status: "loading" });
      return;
    }
    if (error) {
      setState({ status: "error", message: error });
      return;
    }
    if (!bytes || !preview) {
      setState({ status: "loading" });
      return;
    }
    const controller = new AbortController();
    setState({ status: "loading" });

    void (async () => {
      const result = await decodeExtendedPreviewInWorker(kind, bytes, fileName, controller.signal);
      if (controller.signal.aborted) return;
      if (kind === "tiff") setState({ status: "tiff", result: result as TiffPreviewResult });
      else if (kind === "font") setState({ status: "font", metadata: result as FontPreviewMetadata, dataBase64: preview.dataBase64 });
      else if (kind === "archive") setState({ status: "archive", bundle: result as ArchivePreviewBundle });
      else if (kind === "sqlite") setState({ status: "sqlite", bytes, database: result as SqliteDatabasePreview });
      else setState({ status: "document", result: result as DocumentPreviewResult });
    })().catch((cause: unknown) => {
      if (!controller.signal.aborted) {
        setState({
          status: "error",
          message: cause instanceof Error ? cause.message : "Could not preview this file.",
        });
      }
    });

    return () => {
      controller.abort();
    };
  }, [bytes, error, fileName, kind, loading, preview]);

  if (state.status === "loading") {
    return (
      <div className="p-3 text-ui-base text-foreground-subtle" data-extended-preview-loading={kind}>
        Loading preview…
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="p-3 text-ui-base text-destructive" role="alert" data-extended-preview-error={kind}>
        {state.message}
      </div>
    );
  }
  if (state.status === "document") {
    return <ExtendedDocumentView result={state.result} onOpenBrowserUrl={onOpenBrowserUrl} />;
  }
  if (state.status === "tiff") {
    return <ExtendedTiffView result={state.result} />;
  }
  if (state.status === "font") {
    return (
      <ExtendedFontView
        metadata={state.metadata}
        dataBase64={state.dataBase64}
        resolvedTheme={resolvedTheme}
        title={fileName}
      />
    );
  }
  if (state.status === "archive") {
    return <ExtendedArchiveView bundle={state.bundle} />;
  }
  return <ExtendedSqliteView bytes={state.bytes} database={state.database} />;
}
