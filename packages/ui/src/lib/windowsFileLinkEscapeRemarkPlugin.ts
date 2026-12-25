import type { Plugin } from "unified";

interface MarkdownPoint {
  offset?: number;
}

interface MarkdownNode {
  children?: MarkdownNode[];
  position?: { end?: MarkdownPoint; start?: MarkdownPoint };
  title?: string | null;
  type: string;
  url?: string;
}

// The complete path and UNC. Only in the fate they are back to the original piece, normal URL Not completely in the rewrite page of this plugin.
// UNC It requires only a single front-driven anti-ride: in the source code `\\host` medium `\\` It is a single point of conversion,
// After the analysis, only one rebound is left, requiring two instead will bring the real need to be recovered UNC All is missed.
const windowsDestinationPattern = /^(?:[a-zA-Z]:[\\/]|\\)/u;

// CommonMark: Link to the target `\X` only when X is ASCII when the point is produced X, The rest is preserved.
// The four sections are !-/, :-@, [-`, {-~, Together is all ASCII the point.
const punctuationEscapePattern = /\\([!-/:-@[-`{-~])/gu;

function unescapeCommonMarkPunctuation(raw: string): string {
  return raw.replace(punctuationEscapePattern, "$1");
}

/**
 * Cut in the form of the nodes destination The original.
 *
 * - within `link` / `image`: `[label](dest)` / `![alt](dest)`, The end `)` The previous part.
 *   Windows Route is not included `](`, Therefore, the last separator is safe to take within the door prohibition; so label/alt
 *   The inner square number will not cut the cutting.
 * - `definition`: `[ref]: dest`, take `]:` The following section. reference link URL by definition
 *   Provided, the same conversion loss is also established here and must be recovered together.
 */
function extractRawDestination(node: MarkdownNode, slice: string): string | null {
  if (node.type === "definition") {
    const marker = slice.indexOf("]:");
    return marker < 0 ? null : slice.slice(marker + 2).trim();
  }

  if (!slice.endsWith(")")) return null;
  const marker = slice.lastIndexOf("](");
  return marker < 0 ? null : slice.slice(marker + 2, -1).trim();
}

/**
 * from VFile Returning the node in the original text was not reversed destination The original.
 *
 * `[x](C:\Users\developer\.orvlet\a.png)` in remark-parse The stage will be `\.`
 * When the point is shifted to eat (`\U` `\z` `\w` These survive because they are not the point behind), mdast got it
 * is `C:\Users\developer.orvlet\a.png`. Loss occur during the analysis period rehype There is a re-write plugin in the stage
 * What we see is the lost line, no recovery — so it must be remark stage
 * to do.
 *
 * Only the original text CommonMark The rule reverses exactly the same node.url"I think the cut is correct and recovered
 * There is no discretion; otherwise it is better to keep the current situation, not to write on the possible wrong path.
 */
function recoverRawDestination(node: MarkdownNode, source: string): string | null {
  const url = node.url;
  if (typeof url !== "string" || !windowsDestinationPattern.test(url)) return null;
  // with title The link needs to analyze the quotation grammatics to place destination At the end, the mistake will count the quotation
  // Route; this scene does not appear, directly leaving the recovery.
  if (node.title !== null && node.title !== undefined) return null;

  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (typeof start !== "number" || typeof end !== "number" || end <= start) return null;

  const raw = extractRawDestination(node, source.slice(start, end));
  // The conversion rules of the shell form are different from the naked form, and are also processed according to the non-refunded original.
  if (raw === null || !raw || raw.startsWith("<") || raw === url) return null;
  if (unescapeCommonMarkPunctuation(raw) !== url) return null;

  return raw;
}

export const windowsFileLinkEscapeRemarkPlugin: Plugin =
  function windowsFileLinkEscapeRemarkPlugin() {
    return (tree: unknown, file: unknown) => {
      const source = String(file ?? "");
      if (!source) return;

      const visit = (node: MarkdownNode): void => {
        if (node.type === "link" || node.type === "image" || node.type === "definition") {
          const raw = recoverRawDestination(node, source);
          if (raw !== null) node.url = raw;
        }

        node.children?.forEach(visit);
      };

      visit(tree as MarkdownNode);
    };
  };
