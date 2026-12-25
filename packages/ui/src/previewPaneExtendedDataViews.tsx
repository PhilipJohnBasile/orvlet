// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Archive Explorer and Read-Only SQLite Browser views for PreviewPaneExtendedContent
// (specs/file-preview.md, row 3293).

import { useEffect, useMemo, useState } from "react";
import { ChevronLeftIcon, ChevronRightIcon, FileIcon, FolderIcon } from "lucide-react";
import {
  archiveEntryImageMimeType,
  type ArchivePreviewBundle,
} from "@orvlet/shared/extended-file-preview";
import {
  readSqliteTablePage,
  SQLITE_PREVIEW_PAGE_SIZE,
  type SqliteDatabasePreview,
} from "@orvlet/shared/sqlite-readonly-reader";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MiB`;
}

export function ExtendedArchiveView({ bundle }: { bundle: ArchivePreviewBundle }) {
  const [folder, setFolder] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [entryState, setEntryState] = useState<
    | { kind: "idle" }
    | { kind: "loading" }
    | { kind: "text"; text: string }
    | { kind: "image"; url: string }
    | { kind: "error"; message: string }
  >({ kind: "idle" });

  const rows = useMemo(() => {
    const map = new Map<
      string,
      { path: string; entryPath: string; directory: boolean; size: number; modified: string | null }
    >();
    for (const item of bundle.entries) {
      const clean = item.path.replace(/^\/+|\/+$/gu, "").replace(/\/{2,}/gu, "/");
      if (!clean.startsWith(folder)) continue;
      const rest = clean.slice(folder.length);
      if (!rest) continue;
      const slash = rest.indexOf("/");
      const path = slash < 0 ? clean : `${folder}${rest.slice(0, slash)}`;
      const directory = slash >= 0 || item.directory;
      const key = directory ? `d:${path}` : `f:${item.path}`;
      const prev = map.get(key);
      if (prev && directory) prev.size += item.size;
      else map.set(key, { path, entryPath: item.path, directory, size: item.size, modified: item.modified });
    }
    return [...map.values()].sort((a, b) => Number(b.directory) - Number(a.directory) || a.path.localeCompare(b.path));
  }, [bundle.entries, folder]);

  useEffect(() => {
    if (!selectedPath) return;
    // The selected entry owns both the worker and its URL, including reads abandoned before paint.
    const controller = new AbortController();
    let imageUrl: string | undefined;
    setEntryState({ kind: "loading" });
    void bundle
      .readEntry(selectedPath, controller.signal)
      .then((raw) => {
        if (controller.signal.aborted) return;
        const imgMime = archiveEntryImageMimeType(selectedPath);
        if (imgMime && typeof URL.createObjectURL === "function") {
          const copy = new Uint8Array(raw.byteLength);
          copy.set(raw);
          imageUrl = URL.createObjectURL(new Blob([copy], { type: imgMime }));
          setEntryState({ kind: "image", url: imageUrl });
          return;
        }
        if (raw.subarray(0, 8192).includes(0)) {
          setEntryState({
            kind: "error",
            message: "Only UTF-8 text and raster images can be previewed inside an archive.",
          });
          return;
        }
        const text = new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, 512 * 1024));
        setEntryState({ kind: "text", text });
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setEntryState({
          kind: "error",
          message: cause instanceof Error ? cause.message : "Could not read archive entry.",
        });
      });
    return () => {
      controller.abort();
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [bundle, selectedPath]);

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="extended-archive-preview">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-ui-xs">
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={selectedPath ? "Back to archive" : "Parent folder"}
          disabled={!selectedPath && !folder}
          onClick={() => {
            if (selectedPath) {
              setSelectedPath(null);
              setEntryState({ kind: "idle" });
            } else {
              setFolder(folder.replace(/(?:[^/]+)?\/$/u, ""));
            }
          }}
        >
          <ChevronLeftIcon className="size-3.5" />
        </Button>
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
          {selectedPath ?? (folder || "Archive contents")}
        </span>
        <span className="shrink-0 text-foreground-subtle tabular-nums">{`${bundle.entries.length} entries`}</span>
      </div>
      {selectedPath ? (
        entryState.kind === "loading" ? (
          <div className="p-3 text-ui-base text-foreground-subtle">Loading entry…</div>
        ) : entryState.kind === "error" ? (
          <div className="p-3 text-ui-base text-destructive" role="alert">
            {entryState.message}
          </div>
        ) : entryState.kind === "image" ? (
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
            <img src={entryState.url} alt={selectedPath} className="max-h-full max-w-full object-contain" />
          </div>
        ) : entryState.kind === "text" ? (
          <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-ui-xs whitespace-pre-wrap break-words text-foreground">
            {entryState.text}
          </pre>
        ) : null
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full border-collapse text-ui-xs" aria-label="Archive entries">
            <thead className="sticky top-0 bg-background text-foreground-subtle">
              <tr>
                <th className="border-b border-border px-3 py-1.5 text-left font-normal">Name</th>
                <th className="border-b border-border px-3 py-1.5 text-right font-normal">Size</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => (
                <tr key={item.directory ? `d:${item.path}` : `f:${item.entryPath}`} className="hover:bg-surface-hover">
                  <td className="border-b border-border/60">
                    <button
                      type="button"
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-foreground"
                      onClick={() => (item.directory ? setFolder(`${item.path}/`) : setSelectedPath(item.entryPath))}
                    >
                      {item.directory ? (
                        <FolderIcon className="size-3.5 shrink-0 text-foreground-subtle" />
                      ) : (
                        <FileIcon className="size-3.5 shrink-0 text-foreground-subtle" />
                      )}
                      <span className="truncate">{item.path.slice(folder.length)}</span>
                    </button>
                  </td>
                  <td className="border-b border-border/60 px-3 py-1.5 text-right text-foreground-subtle tabular-nums">
                    {formatBytes(item.size)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function ExtendedSqliteView({
  bytes,
  database,
}: {
  bytes: Uint8Array;
  database: SqliteDatabasePreview;
}) {
  const [selectedTable, setSelectedTable] = useState(database.tables[0]?.name ?? "");
  const [page, setPage] = useState(0);

  useEffect(() => {
    setSelectedTable(database.tables[0]?.name ?? "");
    setPage(0);
  }, [database]);

  const pageData = useMemo(() => {
    if (!selectedTable) return null;
    try {
      return readSqliteTablePage(bytes, database, selectedTable, page, SQLITE_PREVIEW_PAGE_SIZE);
    } catch {
      return null;
    }
  }, [bytes, database, page, selectedTable]);

  if (database.tables.length === 0) {
    return <div className="p-3 text-ui-base text-foreground-subtle">This SQLite database has no readable tables.</div>;
  }
  const activeTable = database.tables.find((t) => t.name === selectedTable) ?? database.tables[0]!;
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="extended-sqlite-preview">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-1.5 text-ui-xs">
        <Select value={selectedTable} onValueChange={(nextValue) => {
            setSelectedTable(nextValue);
            setPage(0);
          }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="SQLite table">
<SelectValue />
</SelectTrigger>
<SelectContent>
          {database.tables.map((t) => (
            <SelectItem value={t.name} key={t.name}>
              {`${t.name} (${t.rowCount.toLocaleString()} rows)`}
            </SelectItem>
          ))}
        </SelectContent>
</Select>
        <div className="ml-auto flex items-center gap-1 text-foreground-subtle tabular-nums">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="Previous rows"
            disabled={page === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            <ChevronLeftIcon className="size-3.5" />
          </Button>
          <span>
            {activeTable.rowCount === 0
              ? "0 rows"
              : `${page * SQLITE_PREVIEW_PAGE_SIZE + 1}–${Math.min(activeTable.rowCount, (page + 1) * SQLITE_PREVIEW_PAGE_SIZE)} of ${activeTable.rowCount.toLocaleString()}`}
          </span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="Next rows"
            disabled={(page + 1) * SQLITE_PREVIEW_PAGE_SIZE >= activeTable.rowCount}
            onClick={() => setPage((p) => p + 1)}
          >
            <ChevronRightIcon className="size-3.5" />
          </Button>
        </div>
      </div>
      <div className="border-b border-border/60 px-3 py-1 text-ui-xs text-foreground-subtle">
        Read-only. Up to 50 columns and 1,024 characters per cell. Blob contents are omitted.
      </div>
      {pageData ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="min-w-full border-collapse text-ui-xs" aria-label={`SQLite table ${pageData.table}`}>
            <thead className="sticky top-0 bg-background">
              <tr>
                {pageData.columns.map((col) => (
                  <th
                    key={col}
                    scope="col"
                    className="border-r border-b border-border px-2.5 py-1.5 text-left font-medium text-foreground whitespace-nowrap"
                  >
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pageData.rows.map((row, rIdx) => (
                <tr key={rIdx} className="even:bg-surface/40">
                  {row.map((cell, cIdx) => (
                    <td
                      key={cIdx}
                      className="max-w-80 border-r border-b border-border/60 px-2.5 py-1 align-top whitespace-pre-wrap break-words text-foreground tabular-nums"
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
