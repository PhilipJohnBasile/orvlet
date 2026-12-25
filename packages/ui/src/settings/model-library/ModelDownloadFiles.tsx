/**
 * Model library → Browse → Details: the per-file picker (row 2457). A GGUF variant's required
 * files stay; its small side files and every MLX file can be left out before the download starts.
 */
import { Checkbox } from "@/components/ui/checkbox.js";
import { formatBytes } from "./modelLibraryShared.js";

export interface DownloadFileChoice {
  readonly path: string;
  readonly size: number;
}

export function ModelDownloadFiles({
  format,
  files,
  requiredCount,
  picked,
  onToggle,
  required = () => false,
}: {
  format: "mlx" | "gguf";
  files: readonly DownloadFileChoice[];
  requiredCount: number;
  picked: (path: string) => boolean;
  onToggle: (path: string) => void;
  required?: (path: string) => boolean;
}) {
  if (files.length === 0) return null;
  return (
    <fieldset className="space-y-1" aria-label="Files" data-testid="model-library-files">
      <legend className="text-ui-base font-medium text-foreground">Files</legend>
      <p className="text-ui-sm text-foreground-subtle">
        {format === "gguf"
          ? `The variant's ${requiredCount} required file${requiredCount === 1 ? "" : "s"} stay; choose the others to download.`
          : "Choose the files to download."}
      </p>
      {files.map((file) => (
        <label key={file.path} className="flex items-center justify-between gap-3 rounded-md px-2 py-1 text-ui-sm hover:bg-surface">
          <span className="flex min-w-0 items-center gap-2">
            <Checkbox disabled={required(file.path)} checked={picked(file.path)} data-testid="model-library-file" onCheckedChange={() => onToggle(file.path)} />
            <span className="truncate font-mono" title={file.path}>
              {file.path}{required(file.path) ? " (required license evidence)" : ""}
            </span>
          </span>
          <span className="shrink-0 text-foreground-subtle">{formatBytes(file.size)}</span>
        </label>
      ))}
    </fieldset>
  );
}
