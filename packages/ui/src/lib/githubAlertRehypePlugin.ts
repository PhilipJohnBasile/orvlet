// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// GitHub-style alert callouts (specs/artifacts.md, row 2245): a block quote whose first line is
// an alert marker ([!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION], case-insensitive)
// becomes a typed callout. The plugin strips the marker from the first paragraph and records the
// alert type as a data attribute; MarkdownBlockquote renders the callout chrome. It runs as a
// rehype plugin after Streamdown's sanitizer, which would otherwise strip the attribute.
import type { Plugin } from "unified";

export const MARKDOWN_ALERT_TYPES = ["note", "tip", "important", "warning", "caution"] as const;
export type MarkdownAlertType = (typeof MARKDOWN_ALERT_TYPES)[number];

const alertMarkerPattern = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n[ \t]*|[ \t]+|$)/iu;

interface HastNode {
  children?: HastNode[];
  properties?: Record<string, unknown>;
  tagName?: string;
  type: string;
  value?: string;
}

function markAlert(blockquote: HastNode): void {
  const paragraph = blockquote.children?.find((child) => child.type === "element");
  if (paragraph?.tagName !== "p") return;
  const first = paragraph.children?.[0];
  if (first?.type !== "text" || typeof first.value !== "string") return;
  const match = alertMarkerPattern.exec(first.value);
  if (!match) return;

  first.value = first.value.slice(match[0].length);
  if (first.value.length === 0) paragraph.children!.shift();
  if ((paragraph.children?.length ?? 0) === 0) {
    blockquote.children = blockquote.children!.filter((child) => child !== paragraph);
  }

  const type = match[1]!.toLowerCase() as MarkdownAlertType;
  (blockquote.properties ??= {})["data-markdown-alert"] = type;
}

export const githubAlertRehypePlugin: Plugin = function githubAlertRehypePlugin() {
  return (tree: unknown) => {
    const visit = (node: HastNode): void => {
      if (node.type === "element" && node.tagName === "blockquote") markAlert(node);
      node.children?.forEach(visit);
    };
    visit(tree as HastNode);
  };
};
