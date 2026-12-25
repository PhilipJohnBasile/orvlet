// "Open artifact" in the artifact review prompt (specs/review-feedback.md, section 2).
import { SparklesIcon } from "lucide-react";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";

export function ArtifactReviewOpenButton({ input, taskId }: { input: unknown; taskId?: string }) {
  const opener = useArtifactOpener();
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const path = typeof record.file_path === "string" ? record.file_path : "";
  if (!opener?.available || !path) return null;
  const title = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
  return (
    <button
      type="button"
      className="flex items-center gap-1 rounded-md px-3 py-1 text-left text-ui-sm text-foreground-subtle hover:text-foreground"
      data-testid="artifact-review-open"
      onClick={() => opener.open({ kind: "file", path, title }, taskId ? { taskId } : undefined)}
    >
      <SparklesIcon className="size-3.5" aria-hidden="true" />
      Open artifact
    </button>
  );
}
