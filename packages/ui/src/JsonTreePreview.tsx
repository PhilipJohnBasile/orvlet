// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Collapsible tree for .json / .jsonc files in the file preview (specs/file-preview.md, "JSON tree").
// Source stays one click away; an invalid file says so and points to Source.
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { ChevronDownIcon, ChevronRightIcon, MessageSquarePlusIcon } from "lucide-react";
import { clampReviewQuote, type ReviewComment } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { parseJsonTree, type JsonNode } from "@/lib/jsoncTree.js";
import { unplacedJsonComments } from "@/lib/jsonUnplacedComments.js";
import { ReviewCommentForm } from "@/review/ReviewCommentForm.js";
import { ReviewFlagContext } from "@/review/ReviewFlagContext.js";

/** Node comments of this file, kept with the task (specs/json-tree-preview.md). */
interface NodeComments {
  comments: readonly ReviewComment[];
  add: (node: JsonNode, body: string) => Promise<boolean>;
}
const NodeCommentsContext = createContext<NodeComments | null>(null);

function nodeValue(node: JsonNode): string {
  const text = node.kind === "object" || node.kind === "array" ? `${node.kind} (${node.children.length})` : (node.text ?? "");
  return clampReviewQuote(text);
}

export function isJsonTreePath(path: string | undefined): boolean {
  return path !== undefined && /\.jsonc?$/iu.test(path);
}

const INITIAL_OPEN_DEPTH = 2;

function Node({ node, depth }: { node: JsonNode; depth: number }) {
  const [open, setOpen] = useState(depth < INITIAL_OPEN_DEPTH);
  const container = node.kind === "object" || node.kind === "array";
  const nodeComments = useContext(NodeCommentsContext);
  const [commenting, setCommenting] = useState(false);
  const mine = nodeComments?.comments.filter((comment) => comment.anchor.kind === "json" && comment.anchor.pointer === node.pointer) ?? [];
  const label = node.key ?? "(root)";
  const summary = container ? (node.kind === "array" ? `[${node.children.length}]` : `{${node.children.length}}`) : node.kind === "string" ? JSON.stringify(node.text) : node.text;
  return (
    <li data-json-pointer={node.pointer} data-json-line={node.line}>
      <div className="flex min-w-0 items-baseline gap-1 font-mono text-ui-sm">
        {container ? (
          <button type="button" aria-expanded={open} aria-label={open ? `Collapse ${label}` : `Expand ${label}`} className="shrink-0" onClick={() => setOpen(!open)}>
            {open ? <ChevronDownIcon className="size-3.5" aria-hidden="true" /> : <ChevronRightIcon className="size-3.5" aria-hidden="true" />}
          </button>
        ) : (
          <span className="inline-block size-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="text-foreground-subtle">{label}</span>
        <span className="min-w-0 truncate text-foreground">{summary}</span>
        {nodeComments ? (
          <button
            type="button"
            aria-label={`Comment on ${node.pointer || "the root"}`}
            title="Comment on this node"
            data-testid="json-node-comment"
            className="shrink-0 text-foreground-subtle hover:text-foreground"
            onClick={() => setCommenting(true)}
          >
            <MessageSquarePlusIcon className="size-3.5" aria-hidden="true" />
          </button>
        ) : null}
        {mine.length > 0 ? (
          <span className="shrink-0 text-ui-xs text-primary" data-testid="json-node-comment-count">{`${mine.length} comment${mine.length === 1 ? "" : "s"}`}</span>
        ) : null}
      </div>
      {mine.map((comment) => (
        <p key={comment.id} className="ml-5 whitespace-pre-wrap break-words text-ui-sm text-foreground-subtle" data-testid="json-node-comment-body">
          {comment.body}
        </p>
      ))}
      {commenting && nodeComments ? (
        <div className="ml-5 py-1">
          <ReviewCommentForm
            quote={`${node.pointer || "(root)"}: ${nodeValue(node)}`}
            onCancel={() => setCommenting(false)}
            onSave={async (body) => {
              const ok = await nodeComments.add(node, body);
              if (ok) setCommenting(false);
              return ok;
            }}
          />
        </div>
      ) : null}
      {container && open && node.children.length > 0 ? (
        <ul className="ml-4 border-l border-border pl-2">
          {node.children.map((child) => (
            <Node key={child.pointer} node={child} depth={depth + 1} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function JsonTreePreview({
  content,
  source,
  file,
}: {
  content: string;
  source: ReactNode;
  /** The file's path and workspace, so node comments can be kept with the open task. */
  file?: { path: string; workspacePath?: string; workspaceIdentity?: string; remoteSessionId?: string };
}) {
  const scope = useContext(ReviewFlagContext);
  const state = useReviewComments({
    taskId: file?.workspacePath ? (scope?.taskId ?? null) : null,
    workspacePath: file?.workspacePath ?? "",
    ...(file?.workspaceIdentity ? { workspaceIdentity: file.workspaceIdentity } : {}),
    ...(file?.remoteSessionId ? { remoteSessionId: file.remoteSessionId } : {}),
  });
  const nodeComments = useMemo<NodeComments | null>(
    () =>
      file && state.available
        ? {
            comments: state.comments.filter((comment) => comment.anchor.kind === "json" && comment.anchor.path === file.path),
            add: async (node, body) =>
              Boolean(await state.add({ kind: "json", path: file.path, pointer: node.pointer, line: node.line, value: nodeValue(node) }, body)),
          }
        : null,
    [file, state],
  );
  const [view, setView] = useState<"tree" | "source">("tree");
  const result = useMemo(() => parseJsonTree(content), [content]);
  // Comments whose node vanished appear in a strip above the tree, with the reason and a way to the raw source.
  const unplaced = useMemo(
    () => (file && nodeComments ? unplacedJsonComments(nodeComments.comments, file.path, result) : []),
    [file, nodeComments, result],
  );
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="json-tree-preview">
      <div role="group" aria-label="JSON view" className="flex shrink-0 items-center gap-1 border-b border-border px-3 py-1">
        {(["tree", "source"] as const).map((value) => (
          <Button key={value} type="button" size="sm" variant={view === value ? "secondary" : "ghost"} aria-pressed={view === value} className="h-6 px-2" data-testid={`json-view-${value}`} onClick={() => setView(value)}>
            {value === "tree" ? "Tree" : "Source"}
          </Button>
        ))}
        {result.ok && !result.strict ? (
          <span className="ml-2 text-ui-sm text-foreground-subtle" data-testid="json-not-strict">
            {`Not strict JSON: ${result.notices.join(" ")}`}
          </span>
        ) : null}
      </div>
      {view === "tree" && unplaced.length > 0 ? (
        <section className="shrink-0 space-y-1 border-b border-border bg-muted/40 px-3 py-2" data-testid="json-unplaced-strip" aria-label="Comments that could not be placed">
          <div className="flex items-center gap-2">
            <span className="text-ui-sm font-medium text-foreground">
              {`${unplaced.length} ${unplaced.length === 1 ? "comment" : "comments"} could not be placed`}
            </span>
            <Button type="button" size="sm" variant="outline" className="h-6 px-2" data-testid="json-unplaced-open-raw" onClick={() => setView("source")}>
              Open raw source
            </Button>
          </div>
          <ul className="space-y-1">
            {unplaced.map(({ comment, reason }) => (
              <li key={comment.id} className="text-ui-sm" data-testid="json-unplaced-comment" data-pointer={comment.anchor.kind === "json" ? comment.anchor.pointer : ""}>
                <span className="text-warning" data-testid="json-unplaced-reason">{reason}</span>{" "}
                <span className="whitespace-pre-wrap break-words text-foreground-subtle">{comment.body}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {view === "source" ? (
        <div className="min-h-0 flex-1">{source}</div>
      ) : result.ok ? (
        <NodeCommentsContext.Provider value={nodeComments}>
          <ul className="min-h-0 flex-1 overflow-auto p-3" data-testid="json-tree">
            <Node node={result.root} depth={0} />
          </ul>
        </NodeCommentsContext.Provider>
      ) : (
        <p role="alert" className="p-3 text-ui-sm text-destructive" data-testid="json-invalid">
          {`This file is not valid JSON (line ${result.line}): ${result.error} Open Source to see and fix it.`}
        </p>
      )}
    </div>
  );
}
