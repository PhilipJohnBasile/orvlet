// Comments on an artifact (specs/review-feedback.md): a text selection in a Markdown or Mermaid
// artifact, or the whole artifact (HTML, SVG and images render in the sandboxed webview, whose
// selection the interface cannot read). Comments are review comments of the task.
import { useRef, useState, type ReactNode } from "react";
import { MessageSquarePlusIcon, MessageSquareTextIcon } from "lucide-react";
import { clampReviewQuote, type ReviewCommentAnchor } from "@orvlet/shared";
import { MarkdownInlineComments } from "@/artifacts/MarkdownInlineComments.js";
import { selectionToSourceLines } from "@/lib/markdownSourceLines.js";
import { Button } from "@/components/ui/button.js";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { ReviewCommentForm } from "@/review/ReviewCommentForm.js";
import { SelectionCommentLayer } from "@/review/SelectionCommentLayer.js";
import { toastCommentSaved, useOpenReviewComments } from "@/review/reviewCommentsOpener.js";
import type { ArtifactSidePaneTab } from "./artifactSidePaneTab.js";

function useArtifactReviewComments(tab: ArtifactSidePaneTab) {
  return useReviewComments({
    taskId: tab.taskId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
  });
}

/** Toolbar actions: Comment on artifact (whole artifact) and Comments (the task's comments pane). */
export function ArtifactCommentActions({
  tab,
  path,
  versionHash,
}: {
  tab: ArtifactSidePaneTab;
  path: string;
  versionHash: string | null;
}) {
  const comments = useArtifactReviewComments(tab);
  const openComments = useOpenReviewComments();
  const [editing, setEditing] = useState(false);
  if (!comments.available) return null;
  const openCount = comments.comments.filter((comment) => comment.status === "open").length;
  return (
    <>
      <Button size="xs" variant="ghost" data-testid="artifact-comment" onClick={() => setEditing(true)}>
        <MessageSquarePlusIcon className="size-3.5" /> Comment on artifact
      </Button>
      {openComments ? (
        <Button size="xs" variant="ghost" data-testid="artifact-comments-open" onClick={() => openComments(tab.taskId)}>
          <MessageSquareTextIcon className="size-3.5" /> {openCount > 0 ? `Comments (${openCount})` : "Comments"}
        </Button>
      ) : null}
      {editing ? (
        <div className="basis-full pt-1">
          <ReviewCommentForm
            onCancel={() => setEditing(false)}
            onSave={async (body) => {
              const saved = await comments.add(
                { kind: "artifact", path, quote: "", ...(versionHash ? { versionHash } : {}) },
                body,
              );
              if (saved) {
                setEditing(false);
                toastCommentSaved(openComments ? () => openComments(tab.taskId) : null);
              }
              return Boolean(saved);
            }}
          />
        </div>
      ) : null}
    </>
  );
}

/** Rendered Markdown or Mermaid text: selecting text offers Comment. */
export function ArtifactSelectionComments({
  tab,
  path,
  versionHash,
  markdownSource,
  children,
}: {
  tab: ArtifactSidePaneTab;
  path: string;
  versionHash: string | null;
  /** The raw Markdown of a rendered preview: a selection is then anchored to its source lines. */
  markdownSource?: string;
  children: ReactNode;
}) {
  const comments = useArtifactReviewComments(tab);
  const openComments = useOpenReviewComments();
  const inlineRoot = useRef<HTMLDivElement | null>(null);
  return (
    <div ref={inlineRoot}>
    {markdownSource === undefined ? null : (
      <MarkdownInlineComments rootRef={inlineRoot} source={markdownSource} path={path} comments={comments.comments} />
    )}
    <SelectionCommentLayer
      enabled={comments.available}
      onSave={async (quote, body) => {
        const lines = markdownSource === undefined ? null : selectionToSourceLines(markdownSource, quote);
        const anchor: ReviewCommentAnchor = lines
          ? {
              kind: "code",
              path,
              startLine: lines.startLine,
              endLine: lines.endLine,
              code: clampReviewQuote(markdownSource!.replace(/\r\n?/gu, "\n").split("\n").slice(lines.startLine - 1, lines.endLine).join("\n")),
            }
          : { kind: "artifact", path, quote, ...(versionHash ? { versionHash } : {}) };
        const saved = await comments.add(anchor, body);
        if (saved) toastCommentSaved(openComments ? () => openComments(tab.taskId) : null);
        return Boolean(saved);
      }}
    >
      {children}
    </SelectionCommentLayer>
    </div>
  );
}
