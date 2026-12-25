// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createElement, useRef } from "react";
import type { Plugin } from "unified";
import { cachedInnerHtml, type MarkdownHastChild, type MarkdownHastElement } from "@/lib/staticMarkdownIslands.js";
import { markdownListPresentation } from "./markdown-list.js";

export const messageMarkdownHeadingClassNames = {
  h1: "mt-6 mb-4 text-ui-xl font-semibold",
  h2: "mt-6 mb-4 text-ui-lg font-semibold",
  h3: "mt-6 mb-4 text-ui-base font-semibold",
  h4: "mt-6 mb-4 text-ui-base font-semibold",
  h5: "mt-6 mb-4 text-ui-base font-medium",
  h6: "mt-6 mb-4 text-ui-base font-normal",
} as const;

export const messageLinkClassName =
  "wrap-anywhere text-ui-base font-medium text-icon-blue no-underline decoration-dotted underline-offset-4 hover:underline";

export function isExternalWebHref(href: string): boolean {
  try {
    const protocol = new URL(href).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

const blockTags = ["p", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6"] as const;
type BlockTag = typeof blockTags[number];
const inlineTags = new Set(["em", "strong", "del", "br"]);
const containerTags = new Set(["ul", "ol", "li", "blockquote"]);
const originals = new WeakMap<object, MarkdownHastElement & { tagName: BlockTag }>();

function isBlock(node: MarkdownHastElement): node is MarkdownHastElement & { tagName: BlockTag } {
  return blockTags.some((tag) => tag === node.tagName);
}

// Build a presentation-only copy. Reject the entire branch on unknown tags or properties.
function proseNode(node: MarkdownHastChild, inertWebLinks: boolean, root = false): MarkdownHastChild | null {
  if (node.type === "text") return node;
  if (node.type !== "element") return null;
  const tag = node.tagName;
  const props = node.properties ?? {};
  const listTag = tag === "ul" || tag === "li" || tag === "ol";
  const webLabel = inertWebLinks && tag === "a"
    && typeof props.href === "string" && isExternalWebHref(props.href);
  if (!webLabel && !listTag && tag !== "p" && !(root && isBlock(node)) && !inlineTags.has(tag)) {
    return null;
  }
  const allowedAttribute = (key: string) =>
    (tag === "ol" && key === "start") || (webLabel && ["href", "target", "rel", "title"].includes(key));
  if (!Object.keys(props).every(allowedAttribute)) return null;

  let children: MarkdownHastChild[] | undefined;
  for (const [index, child] of node.children.entries()) {
    const prose = proseNode(child, inertWebLinks);
    if (!prose) return null;
    if (prose !== child) {
      children ??= [...node.children];
      children[index] = prose;
    }
  }
  if (webLabel) {
    return {
      ...node,
      tagName: "span",
      properties: { className: messageLinkClassName, title: props.href },
      children: children ?? node.children,
    };
  }
  if (listTag && !root) {
    return { ...node, properties: { ...markdownListPresentation[tag], ...props }, children: children ?? node.children };
  }
  if (tag === "strong") {
    return { ...node, properties: { className: "font-medium" }, children: children ?? node.children };
  }
  return children ? { ...node, children } : node;
}

// Replace before hast-to-jsx-runtime walks children. Only this plugin can create a trusted
// placeholder: author-controlled tags, attributes and strings cannot supply its HTML.
export const chatStaticProsePlugin: Plugin<[{ inertWebLinks?: boolean }?]> = (options) => (tree) => {
  function visit(children: MarkdownHastChild[]) {
    for (const [index, node] of children.entries()) {
      if (node.type !== "element") continue;
      const prose = isBlock(node) && proseNode(node, options?.inertWebLinks === true, true);
      if (prose && prose.type === "element" && isBlock(prose)) {
        const placeholder: MarkdownHastElement = { type: "element", tagName: "orvlet-prose", properties: {}, children: [] };
        originals.set(placeholder, prose);
        children[index] = placeholder;
      } else if (containerTags.has(node.tagName)) {
        visit(node.children as MarkdownHastChild[]);
      }
    }
  }
  visit((tree as unknown as { children: MarkdownHastChild[] }).children);
};

// Streamdown reparses on some prop changes. Only the last allowlisted projection of this
// mounted block is retained. Compare its semantic fields, ignoring parser source positions.
function sameProse(left: MarkdownHastChild, right: MarkdownHastChild): boolean {
  if (left === right) return true;
  if (left.type === "text") return right.type === "text" && left.value === right.value;
  if (right.type !== "element" || left.tagName !== right.tagName || left.children.length !== right.children.length) {
    return false;
  }
  const previous = left.properties ?? {};
  const next = right.properties ?? {};
  const keys = Object.keys(previous);
  return keys.length === Object.keys(next).length && keys.every(key => previous[key] === next[key])
    && left.children.every((child, index) => sameProse(child, right.children[index]!));
}

export function ChatStaticProse({ node }: { node?: object }) {
  const last = useRef<MarkdownHastElement | null>(null);
  const original = node && originals.get(node);
  if (!original) return null;
  if (!last.current || !sameProse(last.current, original)) last.current = original;

  const tag = original.tagName;
  const presentation = tag === "ul" || tag === "ol" || tag === "li" ? markdownListPresentation[tag]
    : tag === "p" ? {} : { className: messageMarkdownHeadingClassNames[tag], "data-streamdown": `heading-${tag.slice(1)}` };
  return createElement(tag, {
    ...presentation,
    "data-static-prose": "",
    ...(typeof original.properties?.start === "number" ? { start: original.properties.start } : {}),
    dangerouslySetInnerHTML: { __html: cachedInnerHtml(last.current, "chat") },
  });
}
