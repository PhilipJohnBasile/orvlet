/**
 * Views of a multi-view artifact and the links that open one (specs/artifacts.md, "Views and
 * links", row 1867). Pure: the renderer lists the views of an HTML artifact, builds the copyable
 * link `orvlet://shortcuts/open-artifact?...#anchor` and shows the artifact on that anchor.
 */

export const ARTIFACT_VIEW_ANCHOR_PATTERN = /^[A-Za-z][A-Za-z0-9._:-]{0,63}$/u;
export const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_VIEWS = 50;

export interface ArtifactView {
  anchor: string;
  label: string;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/gu, "&")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'");
}

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "iu").exec(tag);
  if (!match) return null;
  return decodeEntities(match[1] ?? match[2] ?? match[3] ?? "").trim();
}

function plainText(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/gu, " ")).replace(/\s+/gu, " ").trim();
}

function humanize(anchor: string): string {
  const words = anchor.replace(/[-_.:]+/gu, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : anchor;
}

/**
 * The views an HTML artifact exposes, in document order: elements marked `data-orvlet-view`, tab
 * panels (`role="tabpanel"`), and `<section>`/`<article>` elements with an id. When the page marks
 * none of those, the targets of its own in-page links (`<a href="#id">`, as a tab bar or table of
 * contents) are the views. An id must be a valid anchor; at most 50 views are listed.
 */
export function extractArtifactViews(html: string): ArtifactView[] {
  const ids = new Set<string>();
  const tagPattern = /<([a-zA-Z][\w-]*)\b([^>]*)>/gu;
  const marked: Array<{ anchor: string; label: string | null; index: number; name: string }> = [];
  for (let match = tagPattern.exec(html); match; match = tagPattern.exec(html)) {
    const name = match[1]!.toLowerCase();
    const tag = match[0];
    const id = attribute(tag, "id");
    if (!id || !ARTIFACT_VIEW_ANCHOR_PATTERN.test(id)) continue;
    ids.add(id);
    const view = attribute(tag, "data-orvlet-view");
    const isView = view !== null || attribute(tag, "role") === "tabpanel" || name === "section" || name === "article";
    if (!isView) continue;
    const label = (view && view.length > 0 ? view : null) ?? attribute(tag, "aria-label") ?? attribute(tag, "data-title") ?? attribute(tag, "title");
    marked.push({ anchor: id, label, index: match.index + tag.length, name });
  }
  const views: ArtifactView[] = [];
  const seen = new Set<string>();
  const add = (anchor: string, label: string) => {
    if (seen.has(anchor) || views.length >= MAX_VIEWS) return;
    seen.add(anchor);
    views.push({ anchor, label: label.slice(0, 80) || humanize(anchor) });
  };
  if (marked.length > 0) {
    for (const entry of marked) {
      const heading = /<h[1-6]\b[^>]*>([\s\S]{0,300}?)<\/h[1-6]>/iu.exec(html.slice(entry.index, entry.index + 600));
      add(entry.anchor, entry.label ?? (heading ? plainText(heading[1]!) : humanize(entry.anchor)));
    }
    return views;
  }
  const linkPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/giu;
  for (let match = linkPattern.exec(html); match; match = linkPattern.exec(html)) {
    const href = attribute(`<a${match[1]}>`, "href");
    if (!href?.startsWith("#")) continue;
    const anchor = href.slice(1);
    if (ids.has(anchor)) add(anchor, plainText(match[2]!));
  }
  return views;
}

export interface ArtifactViewLinkTarget {
  taskId: string;
  /** `workspaceIdentity?.trim() || workspacePath`. */
  workspace: string;
  artifactId: string;
  anchor?: string;
}

/** `orvlet://shortcuts/open-artifact?task=…&workspace=…&artifact=…#anchor` (the artifact link plus the view anchor). */
export function buildArtifactViewLink(target: ArtifactViewLinkTarget): string {
  const url = new URL("orvlet://shortcuts/open-artifact");
  url.searchParams.set("task", target.taskId);
  url.searchParams.set("workspace", target.workspace);
  url.searchParams.set("artifact", target.artifactId);
  if (target.anchor !== undefined) {
    if (!ARTIFACT_VIEW_ANCHOR_PATTERN.test(target.anchor)) throw new Error("Invalid view anchor");
    url.hash = target.anchor;
  }
  return url.toString();
}

/** The mounted artifact address showing one view; an invalid anchor leaves the address alone. */
export function withArtifactViewAnchor(mountUrl: string, anchor: string | undefined | null): string {
  if (!anchor || !ARTIFACT_VIEW_ANCHOR_PATTERN.test(anchor)) return mountUrl;
  const hashIndex = mountUrl.indexOf("#");
  const base = hashIndex < 0 ? mountUrl : mountUrl.slice(0, hashIndex);
  return `${base}#${anchor}`;
}
