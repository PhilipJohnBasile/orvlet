"use client";

import type { ComponentProps } from "react";
import { cn } from "@/components/lib/utils.js";

type MarkdownListNodeProp = {
  node?: unknown;
};

export const markdownListPresentation = {
  ul: {
    className: "my-3 list-outside list-disc space-y-1.5 pl-5 marker:text-foreground-subtlest [&_ul]:my-1.5 [&_ol]:my-1.5",
    "data-markdown-list": "unordered",
    "data-streamdown": "unordered-list",
  },
  ol: {
    className: "my-3 list-inside list-decimal space-y-1.5 pl-0 marker:text-foreground-subtlest [&_ul]:my-1.5 [&_ol]:my-1.5",
    "data-markdown-list": "ordered",
    "data-streamdown": "ordered-list",
  },
  li: { className: "pl-1 [&>p]:my-0 [&>p]:inline", "data-streamdown": "list-item" },
} as const;

export type MarkdownUnorderedListProps = ComponentProps<"ul"> & MarkdownListNodeProp;

export function MarkdownUnorderedList({
  className,
  node: _node,
  ...props
}: MarkdownUnorderedListProps) {
  return (
    <ul
      {...markdownListPresentation.ul}
      className={cn(markdownListPresentation.ul.className, className)}
      {...props}
    />
  );
}

export type MarkdownOrderedListProps = ComponentProps<"ol"> & MarkdownListNodeProp;

export function MarkdownOrderedList({
  className,
  node: _node,
  ...props
}: MarkdownOrderedListProps) {
  return (
    <ol
      {...markdownListPresentation.ol}
      className={cn(markdownListPresentation.ol.className, className)}
      {...props}
    />
  );
}

export type MarkdownListItemProps = ComponentProps<"li"> & MarkdownListNodeProp;

export function MarkdownListItem({ className, node: _node, ...props }: MarkdownListItemProps) {
  return (
    <li
      {...markdownListPresentation.li}
      className={cn(markdownListPresentation.li.className, className)}
      {...props}
    />
  );
}
