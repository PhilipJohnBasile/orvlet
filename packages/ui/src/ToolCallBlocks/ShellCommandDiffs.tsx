import { bashOutputDisplaySchema } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";

/** Display-only projection. File reads remain on the task's owning Host. */
export function ShellCommandDiffs({
  output,
  toolCallId,
  onOpenCodeViewer,
}: {
  output: unknown;
  toolCallId?: string;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
}) {
  const display =
    output && typeof output === "object" ? (output as { display?: unknown }).display : undefined;
  const parsed = bashOutputDisplaySchema.safeParse(display);
  const candidate = parsed.success ? parsed.data.fileObservations : undefined;
  const observations =
    candidate && (!toolCallId || candidate.toolCallId === toolCallId) ? candidate : undefined;
  if (!observations) return null;
  const discovered = observations.discovered;
  return (
    <section className="space-y-2 pb-2 pl-6 text-ui-sm" aria-label="Shell file observations">
      {discovered ? (
        <div className="space-y-1" data-testid="shell-changed-files">
          {discovered.status === "ok" ? (
            <p className="text-foreground-subtle">
              {discovered.files.length === 0
                ? "No changed files were seen during this command (Git status)."
                : `Files changed during this command (Git status; other processes may also have written them):`}
            </p>
          ) : (
            <p className="text-foreground-subtle">Changed files are not listed: {discovered.reason}</p>
          )}
          {discovered.files.length > 0 ? (
            <ul className="space-y-0.5">
              {discovered.files.map((file) => {
                const absolutePath = discovered.root ? `${discovered.root.replace(/\/+$/u, "")}/${file.path}` : file.path;
                const fileName = file.path.split("/").at(-1) || file.path;
                // With an automatic diff, Open shows that diff in the diff pane; otherwise the file.
                const canOpenDiff = Boolean(onOpenCodeViewer && file.patch);
                const canOpenFile =
                  !canOpenDiff && Boolean(onOpenCodeViewer && discovered.root) && file.change !== "deleted" && file.change !== "reverted";
                return (
                  <li key={file.path} className="min-w-0" data-shell-change={file.change}>
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="w-16 shrink-0 text-foreground-subtle">{file.change}</span>
                      <span className="min-w-0 truncate font-mono">{file.path}</span>
                      {canOpenDiff || canOpenFile ? (
                        <Button
                          type="button"
                          variant="link"
                          size="xs"
                          className="h-auto px-0"
                          aria-label={canOpenDiff ? `Open diff for ${file.path}` : `Open ${file.path}`}
                          onClick={() =>
                            onOpenCodeViewer?.(
                              canOpenDiff
                                ? {
                                    type: "patch",
                                    title: `Shell command changes: ${fileName}${file.truncated ? " (truncated)" : ""}`,
                                    path: absolutePath,
                                    patch: file.patch!,
                                  }
                                : { type: "file", title: fileName, path: absolutePath },
                            )
                          }
                        >
                          {canOpenDiff ? "Open diff" : "Open"}
                        </Button>
                      ) : null}
                    </div>
                    {file.patch ? (
                      <details className="ml-[4.5rem] mt-0.5" data-testid="shell-changed-file-diff">
                        <summary className="cursor-pointer text-foreground-subtle">
                          Diff{file.truncated ? " (truncated; not the full change)" : ""}
                        </summary>
                        <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap font-mono">{file.patch}</pre>
                      </details>
                    ) : file.diffUnavailable ? (
                      <p className="ml-[4.5rem] text-foreground-subtle">No diff: {file.diffUnavailable}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {discovered.truncated ? (
            <p className="text-foreground-subtle">More changed files are not listed.</p>
          ) : null}
        </div>
      ) : null}
      {observations.files.length === 0 ? null : (
        <>
      <p className="text-foreground-subtle">
        Changes observed during this command. Other processes may have edited these files; this is
        not proof of exclusive authorship.
      </p>
      <p className="text-ui-xs text-foreground-subtle">
        Observation interval: {observations.startedAt} — {observations.completedAt}
      </p>
      {observations.files.map((file) => {
        const openDiff = () => {
          if (file.status !== "changed" || !file.patch || !onOpenCodeViewer) return;
          const fileName = file.path.split(/[\\/]/u).at(-1) || file.path;
          onOpenCodeViewer({
            type: "patch",
            title: `Shell command changes: ${fileName}${file.truncated ? " (truncated)" : ""}`,
            path: file.path,
            patch: file.patch,
          });
        };
        return (
          <details key={file.path} className="rounded-md border border-border p-2">
            <summary className="cursor-pointer break-all">
              {file.path}: {file.status}
            </summary>
            {file.reason ? <p className="mt-2 text-foreground-subtle">{file.reason}</p> : null}
            {file.status === "changed" && file.patch && onOpenCodeViewer ? (
              <Button
                type="button"
                variant="link"
                size="xs"
                className="mt-1 h-auto px-0"
                aria-label={`Open diff for ${file.path}`}
                onClick={openDiff}
              >
                Open diff
              </Button>
            ) : null}
            {file.patch ? (
              <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap font-mono">
                {file.patch}
              </pre>
            ) : null}
            {file.truncated ? (
              <p className="text-foreground-subtle">Diff truncated; this is not the full change.</p>
            ) : null}
          </details>
        );
      })}
        </>
      )}
    </section>
  );
}
