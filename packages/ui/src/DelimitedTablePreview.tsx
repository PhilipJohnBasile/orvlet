// CSV and TSV as a table in the file preview (row 2479, specs/file-preview.md "Tables"). Cells are text, never markup;
// Source stays one click away and shows the file as written.
import { useMemo, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button.js";
import { delimiterForPath, parseDelimited } from "@/lib/delimitedTable.js";

export function isDelimitedTablePath(path: string | undefined): boolean {
  return delimiterForPath(path) !== null;
}

export function DelimitedTablePreview({ content, path, source }: { content: string; path: string | undefined; source: ReactNode }) {
  const [showSource, setShowSource] = useState(false);
  const delimiter = delimiterForPath(path);
  const parsed = useMemo(() => (delimiter ? parseDelimited(content, delimiter) : null), [content, delimiter]);
  if (!parsed || showSource) {
    return (
      <div className="flex h-full min-h-0 flex-col" data-testid="delimited-source">
        {parsed ? (
          <div className="shrink-0 px-3 py-1">
            <Button type="button" size="sm" variant="ghost" onClick={() => setShowSource(false)} data-testid="delimited-show-table">
              Table
            </Button>
          </div>
        ) : null}
        <div className="min-h-0 flex-1">{source}</div>
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="delimited-table-preview">
      <div className="flex shrink-0 items-center gap-2 px-3 py-1 text-ui-sm text-foreground-subtle">
        <Button type="button" size="sm" variant="ghost" onClick={() => setShowSource(true)} data-testid="delimited-show-source">
          Source
        </Button>
        {parsed.ok ? <span>{`${parsed.table.rows.length} rows, ${parsed.table.header.length} columns`}</span> : null}
      </div>
      {parsed.ok ? (
        <div className="min-h-0 flex-1 overflow-auto px-3 pb-3">
          <table className="border-collapse text-ui-sm">
            <thead className="sticky top-0 bg-background">
              <tr>
                {parsed.table.header.map((cell, column) => (
                  <th key={column} className="border border-border px-2 py-1 text-left font-medium">{cell}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {parsed.table.rows.map((row, index) => (
                <tr key={index}>
                  {row.map((cell, column) => (
                    <td key={column} className="max-w-96 truncate border border-border px-2 py-1 align-top" title={cell}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {parsed.table.truncated.rows > 0 || parsed.table.truncated.columns > 0 || parsed.table.truncated.cells ? (
            <p className="pt-2 text-ui-sm text-foreground-subtle" data-testid="delimited-truncated">
              {[
                parsed.table.truncated.rows > 0 ? `${parsed.table.truncated.rows} more rows` : null,
                parsed.table.truncated.columns > 0 ? `${parsed.table.truncated.columns} more columns` : null,
                parsed.table.truncated.cells ? "long cells shortened" : null,
              ].filter(Boolean).join(", ")}{" "}
              not shown. Use Source for the whole file.
            </p>
          ) : null}
        </div>
      ) : (
        <p className="px-3 text-ui-base text-foreground-subtle" data-testid="delimited-message">{parsed.message}</p>
      )}
    </div>
  );
}
