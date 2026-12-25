import type { TrainingMemoryTableCell } from "@orvlet/shared";
import { formatBytes } from "./modelLibraryShared.js";

/** Estimated memory by sequence length, batch size and gradient checkpointing (the memory profiler's table). */
export function TrainingMemoryTable({ cells }: { cells: readonly TrainingMemoryTableCell[] }) {
  const lengths = [...new Set(cells.map((cell) => cell.maxSequenceLength))];
  const columns = [...new Set(cells.map((cell) => `${cell.batchSize}:${cell.gradientCheckpointing}`))];
  const cell = (length: number, column: string) =>
    cells.find((item) => item.maxSequenceLength === length && `${item.batchSize}:${item.gradientCheckpointing}` === column);
  return (
    <table className="text-ui-xs text-foreground-subtle" data-testid="train-memory-table">
      <caption className="pb-1 text-left">Estimated memory with these settings (upper bounds; the job shows the measured peak)</caption>
      <thead>
        <tr>
          <th className="pr-3 text-left font-medium">Sequence length</th>
          {columns.map((column) => {
            const [batch, checkpointing] = column.split(":");
            return (
              <th key={column} className="pr-3 text-left font-medium">
                batch {batch}
                {checkpointing === "true" ? ", checkpointing" : ""}
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {lengths.map((length) => (
          <tr key={length}>
            <td className="pr-3">{length.toLocaleString("en-US")}</td>
            {columns.map((column) => {
              const item = cell(length, column);
              return (
                <td key={column} className={item?.level === "too-large" ? "pr-3 text-destructive" : "pr-3"}>
                  {item?.requiredBytes ? formatBytes(item.requiredBytes) : "–"}
                  {item?.level === "too-large" ? " (too large)" : ""}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
