// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// First-party zero-dependency streaming GFM Markdown + Native Chromium 146 MathML Core React surface.
import * as React from "react";
import type { MarkdownLinkDefinitions } from "@orvlet/shared/markdown-chunks";
import type { Pluggable, PluggableList } from "unified";
import {
  balanceStreamingMarkdown,
  mdastToHast,
  parseMarkdownBlocks,
  type OrvletHastNode,
  type OrvletMdNode,
} from "./orvletMarkdownParser.js";

export type { OrvletHastNode, OrvletMdNode };

const noopPlugin: Pluggable = () => () => undefined;
export const defaultRemarkPlugins: Record<string, Pluggable> = { gfm: noopPlugin };
export const defaultRehypePlugins: Record<string, Pluggable> = { sanitize: noopPlugin };

export const cjk = {
  name: "cjk",
  type: "cjk",
  remarkPlugins: [] as PluggableList,
  remarkPluginsBefore: [] as PluggableList,
  remarkPluginsAfter: [] as PluggableList,
};

export const code = { name: "code", type: "code" };

export function createMathPlugin(options: { singleDollarTextMath?: boolean } = {}) {
  return { name: "math", type: "math", singleDollarTextMath: options.singleDollarTextMath !== false };
}

function runPlugins(tree: unknown, plugins: PluggableList | undefined, source: string): void {
  if (!plugins) return;
  for (const entry of plugins) {
    const [fn, opts] = Array.isArray(entry) ? [entry[0], entry[1]] : [entry, undefined];
    if (typeof fn !== "function") continue;
    try {
      const transformer = (fn as (o?: unknown) => unknown)(opts);
      if (typeof transformer === "function") (transformer as (t: unknown, file: unknown) => void)(tree, source);
    } catch {
      // Ignore third-party unified plugins requiring full processor context.
    }
  }
}

/**
 * Cooperative bounded LRU cache for settled (`mode === "static"`) Markdown HAST trees (row 3316).
 * Strictly isolated from live streaming turns and stateful reveal plugins so settled history never
 * recomputes or re-animates on remount/virtual-scroll recycle, and streaming turns never pollute
 * or alias across messages.
 */
const STATIC_HAST_CACHE_MAX_ENTRIES = 128;
const staticHastCache = new Map<string, OrvletHastNode>();
const pluginIds = new WeakMap<Function, number>();
const linkDefinitionIds = new WeakMap<MarkdownLinkDefinitions, number>();
let nextPluginId = 1;
let nextLinkDefinitionId = 1;
let staticHastCacheHits = 0;
let staticHastCacheMisses = 0;

function getPluginId(fn: Function): number {
  let id = pluginIds.get(fn);
  if (id === undefined) {
    id = nextPluginId++;
    pluginIds.set(fn, id);
  }
  return id;
}

function getLinkDefinitionsKey(linkDefinitions: MarkdownLinkDefinitions | undefined): string {
  if (!linkDefinitions || linkDefinitions.size === 0) return "none";
  let id = linkDefinitionIds.get(linkDefinitions);
  if (id === undefined) {
    id = nextLinkDefinitionId++;
    linkDefinitionIds.set(linkDefinitions, id);
  }
  return `defs:${id}:${linkDefinitions.size}`;
}

function isNonCacheablePlugin(fn: Function): boolean {
  const flagged = fn as Function & { cacheable?: boolean };
  return flagged.cacheable === false || fn.name.startsWith("streamingRevealRehypePlugin$");
}

function buildPluginListCacheKey(plugins: PluggableList | undefined): string | null {
  if (!plugins || plugins.length === 0) return "";
  const parts: string[] = [];
  for (const entry of plugins) {
    const [fn, opts] = Array.isArray(entry) ? [entry[0], entry[1]] : [entry, undefined];
    if (typeof fn !== "function") return null;
    if (isNonCacheablePlugin(fn)) return null;
    let optKey = "";
    if (opts !== undefined) {
      try {
        optKey = JSON.stringify(opts);
      } catch {
        return null;
      }
    }
    parts.push(`${getPluginId(fn)}:${fn.name}:${optKey}`);
  }
  return parts.join("|");
}

function readStaticHastCache(key: string): OrvletHastNode | undefined {
  const cached = staticHastCache.get(key);
  if (!cached) return undefined;
  // Refresh LRU recency.
  staticHastCache.delete(key);
  staticHastCache.set(key, cached);
  staticHastCacheHits += 1;
  return cached;
}

function writeStaticHastCache(key: string, hast: OrvletHastNode): void {
  if (staticHastCache.has(key)) {
    staticHastCache.delete(key);
  } else if (staticHastCache.size >= STATIC_HAST_CACHE_MAX_ENTRIES) {
    const oldest = staticHastCache.keys().next().value;
    if (oldest !== undefined) staticHastCache.delete(oldest);
  }
  staticHastCache.set(key, hast);
}

export function getStaticMarkdownCacheStats(): {
  size: number;
  hits: number;
  misses: number;
} {
  return {
    size: staticHastCache.size,
    hits: staticHastCacheHits,
    misses: staticHastCacheMisses,
  };
}

export function clearStaticMarkdownCacheForTest(): void {
  staticHastCache.clear();
  staticHastCacheHits = 0;
  staticHastCacheMisses = 0;
}

function parseInlineStyleString(style: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const decl of style.split(";")) {
    const colon = decl.indexOf(":");
    if (colon <= 0) continue;
    const rawKey = decl.slice(0, colon).trim();
    const rawVal = decl.slice(colon + 1).trim();
    if (!rawKey || !rawVal) continue;
    const key = rawKey.startsWith("--")
      ? rawKey
      : rawKey.replace(/-([a-z])/gu, (_, ch: string) => ch.toUpperCase());
    out[key] = rawVal;
  }
  return out;
}

function hastToReact(
  node: OrvletHastNode,
  components: Record<string, React.ComponentType<any>> | undefined,
  key: React.Key,
): React.ReactNode {
  if (node.type === "text") return node.value ?? "";
  if (node.type === "root") return (node.children ?? []).map((c, idx) => hastToReact(c, components, idx));
  if (node.type !== "element" || !node.tagName) return null;

  const rawProps = node.properties ?? {};
  if (typeof rawProps["data-orvlet-mathml"] === "string") {
    return <span key={key} dangerouslySetInnerHTML={{ __html: rawProps["data-orvlet-mathml"] }} />;
  }

  const reactProps: Record<string, unknown> = { key };
  for (const [k, v] of Object.entries(rawProps)) {
    if (k === "className") reactProps.className = Array.isArray(v) ? v.join(" ") : v;
    else if (k === "style" && typeof v === "string") reactProps.style = parseInlineStyleString(v);
    else reactProps[k] = v;
  }

  const Custom = components?.[node.tagName];
  const children = (node.children ?? []).map((c, idx) => hastToReact(c, components, idx));
  if (Custom) return React.createElement(Custom, { ...reactProps, node }, children.length > 0 ? children : undefined);
  const voidTag = node.tagName === "br" || node.tagName === "hr" || node.tagName === "img" || node.tagName === "input";
  if (node.tagName === "input" && "checked" in reactProps && !("onChange" in reactProps)) {
    reactProps.readOnly = true;
  }
  return React.createElement(node.tagName, reactProps, voidTag ? undefined : children);
}

export interface StreamdownProps {
  children?: string;
  linkDefinitions?: MarkdownLinkDefinitions;
  className?: string;
  components?: Record<string, React.ComponentType<any>>;
  remarkPlugins?: PluggableList;
  rehypePlugins?: PluggableList;
  plugins?: { math?: unknown; [key: string]: unknown };
  parseIncompleteMarkdown?: boolean;
  mode?: "static" | "streaming";
  [key: string]: unknown;
}

export const Streamdown = React.memo(function Streamdown({
  children = "",
  linkDefinitions,
  className,
  components,
  remarkPlugins,
  rehypePlugins,
  plugins,
  parseIncompleteMarkdown,
  mode = "static",
}: StreamdownProps) {
  const enableMath = Boolean(plugins && "math" in plugins && plugins.math);
  const hast = React.useMemo(() => {
    const source = parseIncompleteMarkdown ? balanceStreamingMarkdown(children) : children;
    // Only settled static turns with cacheable plugins may use the shared HAST LRU cache.
    // Streaming turns and stateful reveal plugins always compile in complete isolation.
    if (mode === "static" && !parseIncompleteMarkdown) {
      const remarkKey = buildPluginListCacheKey(remarkPlugins);
      const rehypeKey = buildPluginListCacheKey(rehypePlugins);
      if (remarkKey !== null && rehypeKey !== null) {
        const cacheKey = `${enableMath ? "m1" : "m0"}|${getLinkDefinitionsKey(linkDefinitions)}|${remarkKey}|${rehypeKey}|${source}`;
        const cached = readStaticHastCache(cacheKey);
        if (cached) return cached;
        staticHastCacheMisses += 1;
        const mdast = parseMarkdownBlocks(source, enableMath, linkDefinitions);
        runPlugins(mdast, remarkPlugins, source);
        const compiled = mdastToHast(mdast);
        runPlugins(compiled, rehypePlugins, source);
        writeStaticHastCache(cacheKey, compiled);
        return compiled;
      }
    }
    const mdast = parseMarkdownBlocks(source, enableMath, linkDefinitions);
    runPlugins(mdast, remarkPlugins, source);
    const compiled = mdastToHast(mdast);
    runPlugins(compiled, rehypePlugins, source);
    return compiled;
  }, [children, enableMath, parseIncompleteMarkdown, remarkPlugins, rehypePlugins, linkDefinitions, mode]);

  const rendered = React.useMemo(
    () => hastToReact(hast, components, "root"),
    [hast, components],
  );

  return (
    <div className={className} data-streamdown="root">
      {rendered}
    </div>
  );
});
