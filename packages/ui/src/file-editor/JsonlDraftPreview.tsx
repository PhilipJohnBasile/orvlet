import { useMemo, useState } from "react";
import { parseJsonlTablePreview } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";

export function isJsonlFileName(fileName: string): boolean {
  return /\.(jsonl|ndjson)$/iu.test(fileName);
}

/** A keyed renderer projection; the FileEditor draft remains the only text owner. */
export function JsonlDraftPreview({ text, fileName }: { text: string; fileName: string }) {
  const [enabled, setEnabled] = useState(false);
  const preview = useMemo(() => {
    if (!enabled) return null;
    try {
      return { table: parseJsonlTablePreview(text), error: null };
    } catch (error) {
      const reason =
        error instanceof RangeError && error.message.includes("nesting")
          ? "Table preview supports at most 64 nested object or array levels."
          : error instanceof RangeError && error.message.includes("input exceeds")
            ? "Table preview is limited to 1 MiB."
            : "Table preview could not be generated.";
      return { table: null, error: `${reason} Text editing remains available.` };
    }
  }, [text, enabled]);
  const table = preview?.table;
  return (
    <section
      className="max-h-[40%] shrink-0 overflow-auto border-t border-border"
      aria-label={`Table preview of ${fileName}`}
      data-testid="file-editor-jsonl-preview"
    >
      <div className="flex items-center gap-2 p-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-pressed={enabled}
          onClick={() => setEnabled((value) => !value)}
          data-testid="file-editor-jsonl-preview-toggle"
        >
          {enabled ? "Hide table preview" : "Table preview"}
        </Button>
        {enabled ? (
          <span className="text-ui-xs text-foreground-subtle">Read-only draft preview</span>
        ) : null}
      </div>
      {preview?.error ? (
        <p role="status" className="px-3 pb-2 text-ui-sm text-foreground-subtle">
          {preview.error}
        </p>
      ) : null}
      {table ? (
        <>
          <div className="px-3 pb-2 text-ui-xs text-foreground-subtle" role="status">
            <p>
              {table.rows.length} rows · {table.columns.length} columns
            </p>
            {table.malformedLines.length ? (
              <p>Malformed lines: {table.malformedLines.join(", ")}</p>
            ) : null}
            {table.truncatedRows ? <p>Preview limited to the first 200 non-empty lines.</p> : null}
            {table.truncatedColumns ? (
              <p>Column limit reached: showing at most 32 columns.</p>
            ) : null}
            {table.truncatedCells ? (
              <p>{table.truncatedCells} cells or headers shortened to 256 UTF-8 bytes.</p>
            ) : null}
          </div>
          <table
            className="w-full border-collapse text-left text-ui-xs"
            aria-label={`JSONL data from ${fileName}`}
          >
            <thead>
              <tr>
                <th scope="col" className="border-b border-border px-3 py-1">
                  Line
                </th>
                {table.columns.map((name, index) => (
                  <th key={index} scope="col" className="border-b border-border px-3 py-1">
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row) => (
                <tr key={row.line}>
                  <th scope="row" className="border-b border-border px-3 py-1 font-normal">
                    {row.line}
                  </th>
                  {row.cells.map((cell, index) => (
                    <td
                      key={index}
                      className="max-w-64 break-words border-b border-border px-3 py-1 whitespace-pre-wrap"
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </section>
  );
}
