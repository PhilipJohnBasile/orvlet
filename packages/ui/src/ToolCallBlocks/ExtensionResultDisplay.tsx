// An extension tool's declarative rendering (specs/extensions.md, "Result display"): Markdown through
// the same renderer as model text, or a table of plain-text cells. Display only; the model got `content`.
import { extensionResultDisplaySchema } from "@orvlet/shared/orvlet-protocol-v4";
import { MessageResponse } from "@/components/ai-elements/message.js";
import type { Theme } from "@/useTheme.js";

export function ExtensionResultDisplay({ output, theme }: { output: unknown; theme?: Theme }) {
  const display = output && typeof output === "object" ? (output as { display?: unknown }).display : undefined;
  const parsed = extensionResultDisplaySchema.safeParse(display);
  if (!parsed.success) return null;
  const result = parsed.data;
  return (
    <section
      className="space-y-1 pb-2 pl-6 text-ui-sm"
      aria-label={`Result from extension ${result.extensionId}`}
      data-testid="extension-result-display"
    >
      <p className="text-ui-xs text-foreground-subtle">Shown by extension {result.extensionId}</p>
      {result.format === "markdown" && result.markdown !== undefined ? (
        <MessageResponse className="min-w-0 break-words" {...(theme ? { theme } : {})}>
          {result.markdown}
        </MessageResponse>
      ) : null}
      {result.format === "table" && result.columns && result.rows ? (
        <div className="max-h-96 overflow-auto rounded-md border border-border">
          <table className="w-full text-left text-ui-sm">
            <thead className="bg-surface">
              <tr>
                {result.columns.map((column, index) => (
                  <th key={index} scope="col" className="px-2 py-1 font-medium">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row, rowIndex) => (
                <tr key={rowIndex} className="border-t border-border">
                  {row.map((cell, cellIndex) => (
                    <td key={cellIndex} className="px-2 py-1 align-top break-words">
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
