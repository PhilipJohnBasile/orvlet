// Add a skill from a folder, a zip or a URL, with a review step before anything is written to the skills
// folder (specs/skill-import.md, row 2623). The Host stages and checks the files; this dialog only shows them.
import { useCallback, useState } from "react";
import { FileArchive, FolderOpen, Link2, Loader2 } from "lucide-react";
import type { ISkillsService } from "@orvlet/services";
import type { SkillImportInspection, SkillImportSource } from "@orvlet/shared/skill-import";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";

type ImportService = Pick<ISkillsService, "inspectSkillImport" | "installSkillImport" | "discardSkillImport">;

function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function SkillImportDialog({
  open,
  onOpenChange,
  service,
  onInstalled,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  service: ImportService;
  onInstalled: () => void;
}) {
  const platform = usePlatform();
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<SkillImportInspection | null>(null);

  const close = useCallback(
    (next: boolean) => {
      if (!next && review) void service.discardSkillImport?.({ inspectionId: review.inspectionId });
      if (!next) {
        setReview(null);
        setError(null);
        setUrl("");
      }
      onOpenChange(next);
    },
    [onOpenChange, review, service],
  );

  const inspect = useCallback(
    async (source: SkillImportSource) => {
      if (!service.inspectSkillImport) return;
      setBusy("Checking the skill…");
      setError(null);
      try {
        setReview(await service.inspectSkillImport({ source }));
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        setBusy(null);
      }
    },
    [service],
  );

  const install = useCallback(async () => {
    if (!review || !service.installSkillImport) return;
    setBusy("Installing…");
    setError(null);
    try {
      await service.installSkillImport({ inspectionId: review.inspectionId, replace: review.exists });
      toast(`Installed skill “${review.name}”`);
      setReview(null);
      onInstalled();
      onOpenChange(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }, [onInstalled, onOpenChange, review, service]);

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-w-2xl" data-testid="skill-import-dialog">
        <DialogHeader>
          <DialogTitle>Add a skill</DialogTitle>
          <DialogDescription>
            Choose a folder, a zip file, a GitHub folder URL or an https link to a zip. Orvlet shows its files and
            commands first; nothing is written to your skills folder until you install it.
          </DialogDescription>
        </DialogHeader>
        {review ? (
          <div className="space-y-3" data-testid="skill-import-review">
            <div>
              <div className="text-ui-sm font-medium">{review.name}</div>
              {review.description ? <div className="text-ui-sm text-muted-foreground">{review.description}</div> : null}
              <div className="text-ui-xs text-muted-foreground">
                From {review.sourceLabel} · {review.files.length} files · {formatBytes(review.totalBytes)}
              </div>
            </div>
            {review.exists ? (
              <p className="text-ui-sm text-destructive" data-testid="skill-import-exists">
                A skill named “{review.name}” already exists and will be replaced.
              </p>
            ) : null}
            {review.warnings.map((warning) => (
              <p key={warning} className="text-ui-sm text-muted-foreground">{warning}</p>
            ))}
            <section aria-label="Commands">
              <h3 className="text-ui-sm font-medium">
                {review.commands.length > 0 ? `Commands this skill can run (${review.commands.length})` : "No commands found"}
              </h3>
              <ul className="max-h-40 overflow-auto font-mono text-ui-xs" data-testid="skill-import-commands">
                {review.commands.map((command, index) => (
                  <li key={`${command.file}:${command.line}:${index}`} className="truncate">
                    {command.file}
                    {command.line > 0 ? `:${command.line}` : ""} — {command.text}
                  </li>
                ))}
              </ul>
            </section>
            <section aria-label="Files">
              <h3 className="text-ui-sm font-medium">Files</h3>
              <ul className="max-h-40 overflow-auto font-mono text-ui-xs" data-testid="skill-import-files">
                {review.files.map((file) => (
                  <li key={file.path} className="flex justify-between gap-3">
                    <span className="truncate">{file.path}</span>
                    <span className="shrink-0 text-muted-foreground">{formatBytes(file.bytes)}</span>
                  </li>
                ))}
              </ul>
            </section>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={Boolean(busy)} onClick={() => close(false)}>Cancel</Button>
              <Button type="button" disabled={Boolean(busy)} data-testid="skill-import-install" onClick={() => void install()}>
                {review.exists ? "Replace skill" : "Install skill"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={Boolean(busy)}
                data-testid="skill-import-folder"
                onClick={async () => {
                  const path = await platform.selectDirectory();
                  if (path) await inspect({ kind: "folder", path });
                }}
              >
                <FolderOpen className="size-4" aria-hidden="true" /> Folder…
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={Boolean(busy)}
                data-testid="skill-import-zip"
                onClick={async () => {
                  const path = await platform.selectFile();
                  if (path) await inspect({ kind: "zip", path });
                }}
              >
                <FileArchive className="size-4" aria-hidden="true" /> Zip file…
              </Button>
            </div>
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (url.trim()) void inspect({ kind: "url", url: url.trim() });
              }}
            >
              <Input
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://github.com/owner/repo/tree/main/skills/name  or  https://…/skill.zip"
                aria-label="Skill URL"
                data-testid="skill-import-url"
              />
              <Button type="submit" variant="outline" disabled={Boolean(busy) || !url.trim()} data-testid="skill-import-url-check">
                <Link2 className="size-4" aria-hidden="true" /> Check
              </Button>
            </form>
          </div>
        )}
        {busy ? (
          <p className="flex items-center gap-2 text-ui-sm text-muted-foreground" role="status">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" /> {busy}
          </p>
        ) : null}
        {error ? <p className="text-ui-sm text-destructive" role="alert" data-testid="skill-import-error">{error}</p> : null}
      </DialogContent>
    </Dialog>
  );
}
