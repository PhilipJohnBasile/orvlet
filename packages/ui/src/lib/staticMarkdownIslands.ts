// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Static-island HAST planner and WeakMap HTML serializer for prose Markdown subtrees
// (specs/file-preview.md, row 3299). Keeps links, file citations, remote images, KaTeX math,
// code blocks, tables, and interactive checkboxes as live React islands while serializing
// static prose subtrees once per immutable AST node.

import { createElement, Fragment, type ReactNode } from "react";

export interface MarkdownHastText {
  readonly type: "text";
  readonly value: string;
}

export interface MarkdownHastElement {
  readonly type: "element";
  readonly tagName: string;
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly children: readonly MarkdownHastChild[];
}

export type MarkdownHastChild = MarkdownHastText | MarkdownHastElement;

export interface MarkdownHastRoot {
  readonly type: "root";
  readonly children: readonly MarkdownHastChild[];
}

export interface MarkdownIslandRenderOptions {
  readonly variant: string;
  readonly isIsland?: (node: MarkdownHastElement) => boolean;
  readonly renderIsland: (node: MarkdownHastElement, key: number) => ReactNode;
}

const STATIC_TAGS = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "ul", "ol", "li",
  "em", "strong", "b", "i", "del", "s", "br", "hr", "span", "sub", "sup",
]);
const VOID_ELEMENTS = new Set(["br", "hr"]);

/** Elements that require live React behavior (citations, image guards, math copy, code, tasks). */
export const DEFAULT_INTERACTIVE_MARKDOWN_TAGS = new Set([
  "a",
  "img",
  "code",
  "pre",
  "input",
  "table",
  "details",
  "summary",
  "button",
  "svg",
  "math",
]);

const SAFE_STATIC_ATTRIBUTES = new Set([
  "class",
  "className",
  "data-markdown-list",
  "data-streamdown",
  "id",
  "dir",
  "lang",
  "title",
  "start",
  "type",
]);

const innerHtmlCache = new WeakMap<MarkdownHastElement, { variant: string; html: string }>();

function escapeHtmlText(value: string): string {
  return value.includes("&") || value.includes("<") || value.includes(">")
    ? value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    : value;
}

function escapeHtmlAttr(value: string): string {
  return value.includes("&") || value.includes('"')
    ? value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    : value;
}

function hasMathOrInteractiveClass(properties?: Readonly<Record<string, unknown>>): boolean {
  if (!properties) return false;
  const rawClass = properties.className ?? properties.class;
  const classes = Array.isArray(rawClass)
    ? rawClass.join(" ")
    : typeof rawClass === "string"
      ? rawClass
      : "";
  return /\b(?:katex|math|task-list-item|orvlet-citation)\b/iu.test(classes);
}

/** Default island classifier preserving citations, math TeX copy, images, code, and checkboxes. */
export function isDefaultMarkdownIsland(node: MarkdownHastElement): boolean {
  if (DEFAULT_INTERACTIVE_MARKDOWN_TAGS.has(node.tagName.toLowerCase())) return true;
  if (hasMathOrInteractiveClass(node.properties)) return true;
  if (node.properties && ("dataCitation" in node.properties || "data-citation" in node.properties)) {
    return true;
  }
  return false;
}

function serializeStaticNode(node: MarkdownHastChild): string {
  if (node.type === "text") return escapeHtmlText(node.value);
  const tag = node.tagName.toLowerCase();
  if (!STATIC_TAGS.has(tag)) return "";
  let html = `<${tag}`;
  if (node.properties) {
    for (const [key, value] of Object.entries(node.properties)) {
      if (value === null || value === undefined || value === false) continue;
      if (!SAFE_STATIC_ATTRIBUTES.has(key)) continue;
      const attrName = key === "className" ? "class" : key;
      const text = Array.isArray(value) ? value.join(" ") : value === true ? "" : String(value);
      html += ` ${attrName}="${escapeHtmlAttr(text)}"`;
    }
  }
  html += ">";
  if (VOID_ELEMENTS.has(tag)) return html;
  for (const child of node.children) html += serializeStaticNode(child);
  return `${html}</${tag}>`;
}

export function cachedInnerHtml(node: MarkdownHastElement, variant: string): string {
  const cached = innerHtmlCache.get(node);
  if (cached?.variant === variant) return cached.html;
  let html = "";
  for (const child of node.children) html += serializeStaticNode(child);
  innerHtmlCache.set(node, { variant, html });
  return html;
}

function reactPropsForStaticElement(node: MarkdownHastElement, key: number): Record<string, unknown> {
  const props: Record<string, unknown> = { key };
  if (!node.properties) return props;
  for (const [propKey, value] of Object.entries(node.properties)) {
    if (value === null || value === undefined || value === false) continue;
    if (!SAFE_STATIC_ATTRIBUTES.has(propKey)) continue;
    if (propKey === "class" || propKey === "className") {
      props.className = Array.isArray(value) ? value.join(" ") : String(value);
    } else {
      props[propKey] = value;
    }
  }
  return props;
}

/**
 * Renders a Markdown HAST root with static prose subtrees serialized once into WeakMap-cached HTML
 * and interactive islands delegated to live React components.
 */
export function renderStaticMarkdownIslands(
  root: MarkdownHastRoot,
  options: MarkdownIslandRenderOptions,
): { node: ReactNode; staticSubtreeCount: number; islandCount: number } {
  const isIsland = options.isIsland ?? isDefaultMarkdownIsland;
  const islands = new Set<MarkdownHastElement>();
  const ancestors = new Set<MarkdownHastElement>();

  const plan = (container: MarkdownHastRoot | MarkdownHastElement): boolean => {
    let hasIslandBelow = false;
    for (const child of container.children) {
      if (child.type !== "element") continue;
      if (isIsland(child)) {
        islands.add(child);
        hasIslandBelow = true;
        continue;
      }
      if (plan(child)) {
        ancestors.add(child);
        hasIslandBelow = true;
      }
    }
    return hasIslandBelow;
  };
  plan(root);

  let staticSubtreeCount = 0;
  const renderChild = (child: MarkdownHastChild, key: number): ReactNode => {
    if (child.type === "text") return child.value;
    if (islands.has(child)) {
      return createElement(Fragment, { key }, options.renderIsland(child, key));
    }
    if (!STATIC_TAGS.has(child.tagName)) return null;
    const props = reactPropsForStaticElement(child, key);
    if (ancestors.has(child)) {
      return createElement(
        child.tagName,
        props,
        ...child.children.map((nested, index) => renderChild(nested, index)),
      );
    }
    staticSubtreeCount += 1;
    if (child.children.length > 0 && !VOID_ELEMENTS.has(child.tagName.toLowerCase())) {
      props.dangerouslySetInnerHTML = { __html: cachedInnerHtml(child, options.variant) };
    }
    return createElement(child.tagName, props);
  };

  return {
    node: root.children.map((child, index) => renderChild(child, index)),
    staticSubtreeCount,
    islandCount: islands.size,
  };
}
