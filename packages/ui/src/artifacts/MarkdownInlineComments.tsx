// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Comment cards under the rendered Markdown blocks they refer to (specs/review-feedback.md,
// "Markdown selections"): a comment anchored to source lines of this file appears after the whole
// block (code fence, table, paragraph) that ends the range. Rendered top-level blocks are matched to
// the source's blocks by order; when the counts differ the cards sit at the end of the preview.
import { useLayoutEffect, useMemo, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { ReviewComment } from "@orvlet/shared";
import { blockIndexForLine, markdownBlockLineRanges } from "@/lib/markdownSourceLines.js";

const HOST_ATTRIBUTE = "data-md-comment-host";

function renderedBlocks(root: HTMLElement): HTMLElement[] {
  const container = root.querySelector<HTMLElement>("[data-markdown-preview], .markdown-body") ?? root;
  // The renderer wraps its output; descend while there is a single wrapper element.
  let parent: HTMLElement = container;
  while (parent.children.length === 1 && parent.firstElementChild instanceof HTMLElement && parent.firstElementChild.children.length > 0) {
    parent = parent.firstElementChild;
  }
  return [...parent.children].filter((child): child is HTMLElement => child instanceof HTMLElement && !child.hasAttribute(HOST_ATTRIBUTE));
}

export function MarkdownInlineComments({
  rootRef,
  source,
  path,
  comments,
}: {
  rootRef: RefObject<HTMLElement | null>;
  source: string;
  path: string;
  comments: readonly ReviewComment[];
}) {
  const ranges = useMemo(() => markdownBlockLineRanges(source), [source]);
  const mine = useMemo(
    () => comments.filter((comment) => comment.anchor.kind === "code" && comment.anchor.path === path),
    [comments, path],
  );
  const [placed, setPlaced] = useState<{ hosts: ReadonlyMap<number, HTMLElement>; assign: ReadonlyMap<string, number> }>({
    hosts: new Map(),
    assign: new Map(),
  });
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const blocks = renderedBlocks(root);
    const created: HTMLElement[] = [];
    const hosts = new Map<number, HTMLElement>();
    const assign = new Map<string, number>();
    const aligned = blocks.length === ranges.length;
    for (const comment of mine) {
      if (comment.anchor.kind !== "code") continue;
      const index = aligned ? blockIndexForLine(ranges, Math.max(comment.anchor.startLine, comment.anchor.endLine)) : blocks.length - 1;
      const key = Math.max(0, index);
      const block = blocks[key];
      if (!block) continue;
      if (!hosts.has(key)) {
        const host = document.createElement("div");
        host.setAttribute(HOST_ATTRIBUTE, String(key));
        block.after(host);
        created.push(host);
        hosts.set(key, host);
      }
      assign.set(comment.id, key);
    }
    setPlaced({ hosts, assign });
    return () => {
      for (const host of created) host.remove();
    };
  }, [mine, ranges, rootRef, source]);
  return (
    <>
      {[...placed.hosts.entries()].map(([key, host]) =>
        createPortal(
          <div className="my-2 space-y-1.5" data-testid="markdown-inline-comments">
            {mine
              .filter((comment) => placed.assign.get(comment.id) === key)
              .map((comment) => (
                <div
                  key={comment.id}
                  className="rounded-md border border-border bg-card px-3 py-1.5 text-ui-sm"
                  data-testid="markdown-inline-comment"
                  data-review-comment-status={comment.status}
                >
                  <p className={`whitespace-pre-wrap break-words ${comment.status === "resolved" ? "text-foreground-subtle line-through" : "text-foreground"}`}>
                    {comment.body}
                  </p>
                </div>
              ))}
          </div>,
          host,
          String(key),
        ),
      )}
    </>
  );
}
