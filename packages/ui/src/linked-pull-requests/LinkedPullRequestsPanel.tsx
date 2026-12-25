// The linked pull requests panel (row 3048, specs/linked-pull-requests.md): stacks grouped, other links
// listed, link by address, unlink, and an explicit refresh. The Host owns the list and every state.
import { useState } from "react";
import { groupLinkedPullRequests, linkedPullRequestKey, type LinkedPullRequest, type LinkedPullRequestsView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";

const STATE_LABEL: Record<LinkedPullRequest["state"], string> = { open: "Open", closed: "Closed", merged: "Merged", settled: "Settled" };

function LinkRow({ link, busy, onUnlink }: { link: LinkedPullRequest; busy: boolean; onUnlink: (key: string) => void }) {
  const key = linkedPullRequestKey(link);
  const ended = link.state === "settled" && link.endedAs ? ` (${link.endedAs})` : "";
  return (
    <li
      data-linked-pull-request={key}
      data-linked-state={link.state}
      className="flex items-center gap-2 rounded-md border border-border p-2 text-ui-sm"
    >
      <span className="min-w-0 flex-1">
        <a href={link.url} target="_blank" rel="noreferrer" className="block truncate font-medium hover:underline">
          {link.owner}/{link.repo}#{link.number}
          {link.title ? ` · ${link.title}` : ""}
        </a>
        <span className="block truncate text-ui-caption text-foreground-subtle">
          {link.headRefName ? `${link.headRefName} → ${link.baseRefName}` : "Not read yet"} · {link.origin === "manual" ? "linked by you" : "created by this task"}
        </span>
      </span>
      <span className="shrink-0 text-ui-caption" data-linked-state-label={link.state}>
        {STATE_LABEL[link.state]}
        {ended}
      </span>
      <Button size="sm" variant="ghost" disabled={busy} aria-label={`Unlink ${link.owner}/${link.repo}#${link.number}`} onClick={() => onUnlink(key)}>
        Unlink
      </Button>
    </li>
  );
}

export function LinkedPullRequestsPanel({
  view,
  busy,
  error,
  onLink,
  onUnlink,
  onRefresh,
}: {
  view: LinkedPullRequestsView;
  busy: boolean;
  error: string;
  onLink: (reference: string) => Promise<boolean>;
  onUnlink: (key: string) => void;
  onRefresh: () => void;
}) {
  const [reference, setReference] = useState("");
  const grouped = groupLinkedPullRequests(view.links);
  return (
    <section aria-label="Linked pull requests" data-testid="linked-pull-requests-panel" className="flex w-96 max-w-full flex-col gap-3 text-ui-base">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-ui-lg font-medium">Linked pull requests</h2>
        <Button size="sm" variant="outline" disabled={busy} onClick={onRefresh} data-testid="linked-pull-requests-refresh">
          Refresh
        </Button>
      </div>
      {view.links.length === 0 ? <p className="text-foreground-subtle">No pull requests are linked to this task.</p> : null}
      {grouped.stacks.map((stack) => (
        <div key={linkedPullRequestKey(stack.layers[0]!)} data-linked-stack={stack.layers.length}>
          <h3 className="mb-1 text-ui-sm font-medium">Stack of {stack.layers.length}</h3>
          <ul className="flex flex-col gap-1">
            {stack.layers.map((link) => (
              <LinkRow key={linkedPullRequestKey(link)} link={link} busy={busy} onUnlink={onUnlink} />
            ))}
          </ul>
        </div>
      ))}
      {grouped.singles.length > 0 ? (
        <div data-linked-singles={grouped.singles.length}>
          {grouped.stacks.length > 0 ? <h3 className="mb-1 text-ui-sm font-medium">Other pull requests</h3> : null}
          <ul className="flex flex-col gap-1">
            {grouped.singles.map((link) => (
              <LinkRow key={linkedPullRequestKey(link)} link={link} busy={busy} onUnlink={onUnlink} />
            ))}
          </ul>
        </div>
      ) : null}
      {grouped.allEnded ? (
        <p role="status" className="text-ui-caption text-foreground-subtle" data-linked-all-ended="true">
          Every linked pull request has ended. Merged ones settle at once; closed ones settle after a day.
        </p>
      ) : null}
      {view.errors && view.errors.length > 0 ? (
        <ul role="status" className="text-ui-caption text-warning">
          {view.errors.map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      ) : null}
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void onLink(reference).then((linked) => {
            if (linked) setReference("");
          });
        }}
      >
        <input
          aria-label="Pull request to link"
          className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1"
          placeholder="Address, owner/repo#12 or number"
          value={reference}
          onChange={(event) => setReference(event.target.value)}
        />
        <Button type="submit" size="sm" disabled={busy || reference.trim() === ""} data-testid="linked-pull-requests-link">
          Link
        </Button>
      </form>
      {error ? (
        <p role="alert" className="break-words text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}
