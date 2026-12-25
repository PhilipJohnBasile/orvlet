import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

/** Tag operations bound to the dialog's Git service and workspace (specs/git-tags.md). */
export interface GitGraphTagOperations {
  create(input: { name: string; commitId: string; message?: string }): Promise<{ annotated: boolean }>;
  remove(name: string): Promise<unknown>;
  push(name: string, remote: string): Promise<unknown>;
  listRemotes(): Promise<string[]>;
  /** Reloads the graph after a successful write so refs show the new state. */
  changed(): void;
}

type Status = { kind: "idle" } | { kind: "busy" } | { kind: "error"; message: string } | { kind: "done"; message: string };

function StatusLine({ status }: { status: Status }) {
  if (status.kind === "error")
    return (
      <p role="alert" className="break-words text-ui-base text-danger" data-git-tag-error="">
        {status.message}
      </p>
    );
  if (status.kind === "done")
    return (
      <p role="status" className="break-words text-ui-base text-success">
        {status.message}
      </p>
    );
  return null;
}

/** "Create tag…" for one commit: lightweight, or annotated when a message is given. */
export function GitCreateTagForm({
  commitId,
  operations,
  initiallyOpen = false,
}: {
  commitId: string;
  operations: GitGraphTagOperations;
  initiallyOpen?: boolean;
}) {
  const nameId = useId();
  const messageId = useId();
  const [open, setOpen] = useState(initiallyOpen);
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  // Another commit starts over; the result of this commit's last write stays visible.
  useEffect(() => {
    setOpen(false);
    setName("");
    setMessage("");
    setStatus({ kind: "idle" });
  }, [commitId]);
  useEffect(() => {
    if (initiallyOpen) setOpen(true);
  }, [commitId, initiallyOpen]);

  if (!open) {
    return (
      <div className="flex flex-col gap-1">
        <Button type="button" size="sm" variant="outline" data-testid="git-tag-create-open" onClick={() => setOpen(true)}>
          Create tag…
        </Button>
        <StatusLine status={status} />
      </div>
    );
  }
  const busy = status.kind === "busy";
  return (
    <form
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3"
      aria-label="Create tag"
      data-testid="git-tag-create-form"
      onSubmit={(event) => {
        event.preventDefault();
        setStatus({ kind: "busy" });
        const trimmed = message.trim();
        operations
          .create({ name: name.trim(), commitId, ...(trimmed ? { message } : {}) })
          .then(
            (result) => {
              setStatus({
                kind: "done",
                message: `Created ${result.annotated ? "annotated" : "lightweight"} tag ${name.trim()}. It was not pushed.`,
              });
              setOpen(false);
              setName("");
              setMessage("");
              operations.changed();
            },
            (error: unknown) => setStatus({ kind: "error", message: getErrorMessage(error) }),
          );
      }}
    >
      <p className="break-all text-ui-caption text-foreground-subtle">Tag commit {commitId}</p>
      <label htmlFor={nameId} className="text-ui-base">
        Tag name
      </label>
      <Input
        id={nameId}
        data-testid="git-tag-name"
        value={name}
        maxLength={200}
        required
        autoComplete="off"
        disabled={busy}
        onChange={(event) => setName(event.target.value)}
      />
      <label htmlFor={messageId} className="text-ui-base">
        Message (optional; makes an annotated tag)
      </label>
      <Textarea
        id={messageId}
        data-testid="git-tag-message"
        value={message}
        maxLength={4_096}
        disabled={busy}
        onChange={(event) => setMessage(event.target.value)}
      />
      <p className="text-ui-caption text-foreground-subtle">
        The tag stays on this computer until you push it. Existing tag names are refused.
      </p>
      <StatusLine status={status} />
      <div className="flex gap-2">
        <Button type="submit" size="sm" data-testid="git-tag-create-submit" disabled={busy || !name.trim()}>
          {busy ? "Creating tag…" : "Create tag"}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** Delete and Push for each tag on a commit. */
export function GitTagRefActions({ tags, operations }: { tags: string[]; operations: GitGraphTagOperations }) {
  const confirm = useConfirmDialog();
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [pushing, setPushing] = useState<{ tag: string; remotes: string[] | null; remote: string } | null>(null);
  const busy = status.kind === "busy";
  // A delete leaves no tag to list; its result still shows.
  if (tags.length === 0 && status.kind === "idle") return null;

  const remove = async (tag: string) => {
    if (
      !(await confirm({
        title: `Delete tag ${tag}?`,
        description: `Delete the tag ${tag} from this repository. Remotes are not changed: if it was pushed, it stays there.`,
        confirmLabel: "Delete tag",
        confirmVariant: "destructive",
        testId: "git-tag-delete-confirm",
      }))
    )
      return;
    setStatus({ kind: "busy" });
    try {
      await operations.remove(tag);
      setStatus({ kind: "done", message: `Deleted tag ${tag} locally.` });
      operations.changed();
    } catch (error) {
      setStatus({ kind: "error", message: getErrorMessage(error) });
    }
  };

  const startPush = (tag: string) => {
    setPushing({ tag, remotes: null, remote: "" });
    operations.listRemotes().then(
      (remotes) => setPushing((current) => (current?.tag === tag ? { tag, remotes, remote: remotes[0] ?? "" } : current)),
      (error: unknown) => {
        setPushing(null);
        setStatus({ kind: "error", message: getErrorMessage(error) });
      },
    );
  };

  const push = async () => {
    if (!pushing?.remote) return;
    const { tag, remote } = pushing;
    setStatus({ kind: "busy" });
    try {
      await operations.push(tag, remote);
      setPushing(null);
      setStatus({ kind: "done", message: `Pushed tag ${tag} to ${remote}.` });
    } catch (error) {
      setStatus({ kind: "error", message: getErrorMessage(error) });
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-2" aria-label="Tag actions" data-testid="git-tag-actions">
      {tags.map((tag) => (
        <div key={tag} className="flex min-w-0 flex-wrap items-center gap-2" data-git-tag={tag}>
          <span className="max-w-48 truncate font-mono text-ui-base text-foreground">{tag}</span>
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid={`git-tag-push-${tag}`} onClick={() => startPush(tag)}>
            Push tag…
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid={`git-tag-delete-${tag}`} onClick={() => void remove(tag)}>
            Delete tag
          </Button>
        </div>
      ))}
      {pushing ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-2" data-testid="git-tag-push-form">
          {pushing.remotes === null ? (
            <span role="status" className="text-ui-base text-foreground-subtle">
              Reading remotes…
            </span>
          ) : pushing.remotes.length === 0 ? (
            <span className="text-ui-base text-foreground-subtle">This repository has no remotes.</span>
          ) : (
            <>
              <label className="text-ui-base" htmlFor={`git-tag-remote-${pushing.tag}`}>
                Push {pushing.tag} to
              </label>
              <Select value={pushing.remote} disabled={busy} onValueChange={(nextValue) => setPushing({ ...pushing, remote: nextValue })}>
<SelectTrigger size="sm" className="h-7" id={`git-tag-remote-${pushing.tag}`} data-testid="git-tag-push-remote">
<SelectValue />
</SelectTrigger>
<SelectContent>
                {pushing.remotes.map((remote) => (
                  <SelectItem value={remote} key={remote}>
                    {remote}
                  </SelectItem>
                ))}
              </SelectContent>
</Select>
              <Button type="button" size="sm" data-testid="git-tag-push-submit" disabled={busy || !pushing.remote} onClick={() => void push()}>
                {busy ? "Pushing…" : "Push this tag"}
              </Button>
            </>
          )}
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setPushing(null)}>
            Cancel
          </Button>
        </div>
      ) : null}
      <StatusLine status={status} />
    </div>
  );
}
