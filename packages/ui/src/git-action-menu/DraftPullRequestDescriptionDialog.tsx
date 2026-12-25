// Draft pull request description (specs/commit-and-pr-instructions.md): generated from the branch's
// commits and diff with the user's and project's instructions. It never posts anything; the user
// copies the text or continues to the Create pull request confirmation.
import { useEffect, useState } from "react";
import type { IGitService } from "@orvlet/services";
import { ClipboardCopyIcon, LoaderIcon, SparklesIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { ForgeReferenceTextarea } from "@/forge-references/ForgeReferenceTextarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export interface PullRequestDraft {
  title: string;
  body: string;
  base: string;
}

/** One generation request; resolves to the draft or an error message. Nothing is posted. */
export type PullRequestDraftSource = "template" | "commits" | "empty";

export async function generatePullRequestDraft(
  gitService: Pick<IGitService, "generatePullRequestDescription">,
  input: { workspacePath: string; workspaceIdentity?: string; base: string; source?: PullRequestDraftSource },
): Promise<{ ok: true; draft: PullRequestDraft; note: string } | { ok: false; message: string }> {
  try {
    const result = await gitService.generatePullRequestDescription({
      workspacePath: input.workspacePath,
      ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
      ...(input.base.trim() ? { baseRef: input.base.trim() } : {}),
      ...(input.source === "commits" ? { useTemplate: false } : {}),
    });
    const note = `Drafted from ${result.commitCount} ${result.commitCount === 1 ? "commit" : "commits"} against ${result.baseRef}${result.templatePath ? `, following ${result.templatePath}` : ""}${result.truncated ? " (the diff was too long and was shortened)" : ""}. Review it before use.`;
    return { ok: true, draft: { title: result.title, body: result.body, base: result.baseRef }, note };
  } catch (error) {
    return { ok: false, message: getErrorMessage(error) };
  }
}

export function DraftPullRequestDescriptionDialog({
  open,
  onOpenChange,
  gitService,
  workspacePath,
  workspaceIdentity,
  branchName,
  onContinueToCreate,
  compareReason,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  gitService: Pick<IGitService, "generatePullRequestDescription" | "getPullRequestCompareUrl">;
  workspacePath: string;
  workspaceIdentity?: string;
  branchName: string | null;
  /** Present when GitHub is set up and no pull request exists; opens the confirmation dialog. */
  onContinueToCreate?: (draft: PullRequestDraft) => void;
  /** Present when GitHub CLI is missing or signed out: why, shown beside a button that opens the prefilled compare page. */
  compareReason?: string;
}) {
  const platform = useOptionalPlatform();
  const [base, setBase] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [source, setSource] = useState<PullRequestDraftSource>("template");

  useEffect(() => {
    if (!open) return;
    setError(null);
    setNote(null);
  }, [open]);

  const generate = async () => {
    if (source === "empty") {
      // An empty description needs no model: the user writes it.
      setTitle("");
      setBody("");
      setNote("Started empty. Write the title and description yourself.");
      return;
    }
    setPending(true);
    setError(null);
    const result = await generatePullRequestDraft(gitService, {
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      base,
      source,
    });
    setPending(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setTitle(result.draft.title);
    setBody(result.draft.body);
    setBase(result.draft.base);
    setNote(result.note);
  };

  const openCompare = async () => {
    try {
      const result = await gitService.getPullRequestCompareUrl({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        base: base.trim() || "main",
        title,
        body,
      });
      if (result.url) await platform?.openExternal(result.url);
      else setError(result.reason ?? "No compare page is available for this remote.");
    } catch (compareError) {
      setError(getErrorMessage(compareError));
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(`${title}\n\n${body}`);
      toast("Copied the title and description.");
    } catch (copyError) {
      toast(`Could not copy: ${getErrorMessage(copyError)}`, { variant: "warning" });
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="max-w-xl gap-4" data-testid="git-pr-draft-dialog">
        <DialogHeader>
          <DialogTitle>Draft pull request description</DialogTitle>
          <DialogDescription>
            Writes a title and description for <code>{branchName ?? "this branch"}</code> from its commits and changes,
            with your pull request instructions. Nothing is posted: copy it, or continue to create the pull request
            yourself.
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-end gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Label htmlFor="git-pr-draft-base">Base branch</Label>
            <Input
              id="git-pr-draft-base"
              value={base}
              placeholder="Default branch"
              onChange={(event) => setBase(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="git-pr-draft-source">Source</Label>
            <Select value={source} onValueChange={(nextValue) => setSource(nextValue as PullRequestDraftSource)}>
<SelectTrigger size="default" className="h-7" id="git-pr-draft-source" data-testid="git-pr-draft-source">
<SelectValue />
</SelectTrigger>
<SelectContent>
              <SelectItem value="template">Repository template (when it has one)</SelectItem>
              <SelectItem value="commits">Commits and changes</SelectItem>
              <SelectItem value="empty">Empty</SelectItem>
            </SelectContent>
</Select>
          </div>
          <Button type="button" disabled={pending} onClick={() => void generate()} data-testid="git-pr-draft-generate">
            {pending ? <LoaderIcon className="animate-spin" /> : <SparklesIcon />}
            Generate
          </Button>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="git-pr-draft-title">Title</Label>
          <Input
            id="git-pr-draft-title"
            value={title}
            data-testid="git-pr-draft-title"
            onChange={(event) => setTitle(event.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="git-pr-draft-body">Description</Label>
          <ForgeReferenceTextarea workspacePath={workspacePath} workspaceIdentity={workspaceIdentity}
            id="git-pr-draft-body"
            rows={10}
            value={body}
            data-testid="git-pr-draft-body"
            onChange={(event) => setBody(event.target.value)}
          />
        </div>
        {note ? <p className="text-ui-sm text-foreground-subtle">{note}</p> : null}
        {compareReason ? (
          <div className="flex items-center gap-2" data-testid="git-pr-draft-compare">
            <p className="min-w-0 flex-1 text-ui-sm text-foreground-subtle">{compareReason}</p>
            <Button type="button" size="sm" variant="outline" disabled={pending || !title.trim()} onClick={() => void openCompare()} data-testid="git-pr-draft-open-compare">
              Open prefilled compare page
            </Button>
          </div>
        ) : null}
        {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={pending || !title.trim()}
            onClick={() => void copy()}
            data-testid="git-pr-draft-copy"
          >
            <ClipboardCopyIcon />
            Copy
          </Button>
          {onContinueToCreate ? (
            <Button
              type="button"
              disabled={pending || !title.trim()}
              onClick={() => onContinueToCreate({ title, body, base })}
              data-testid="git-pr-draft-continue"
            >
              Create pull request…
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
