// Plugin references use a strict canonical form for parsing.
// The Contract:
// - Only accepts the Markdown link destination form `plugin://stable-id`; the protocol name is case-sensitive (lowercase only).
// - stable-id must be `name@marketplace`; both parts match [A-Za-z0-9][A-Za-z0-9._-]*, total length ≤ 256.
// - Rejects query, fragment, credentials, empty string, control characters, and `%` (no hidden percent-decoding).
// - Identity comes from the destination; the label never participates in analysis.

const PLUGIN_REFERENCE_SCHEME = "plugin://";
// and mentionMarkdown keep link syntax consistent: the label supports \ escapes, the destination supports <...> or the bare form.
const MARKDOWN_LINK_PATTERN =
  /\[(?:\\.|[^\\\]])*\]\((?:<((?:\\.|[^>])*?)>|((?:\\.|[^)\s])*))\)/g;
const PLUGIN_ID_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const MAX_PLUGIN_REFERENCES_PER_TURN = 8;
const MAX_PLUGIN_STABLE_ID_LENGTH = 256;

/**
 * Tests whether a candidate string is a strictly valid plugin stable ID (`name@marketplace`).
 * The test is used by both the parser and as a defense on the output side (fail closed).
 */
export function isValidPluginStableId(candidate: string): boolean {
  if (candidate.length === 0 || candidate.length > MAX_PLUGIN_STABLE_ID_LENGTH) {
    return false;
  }
  const separatorIndex = candidate.indexOf("@");
  if (separatorIndex <= 0 || separatorIndex !== candidate.lastIndexOf("@")) {
    return false;
  }
  const name = candidate.slice(0, separatorIndex);
  const marketplace = candidate.slice(separatorIndex + 1);
  // The character-set test is the complete security boundary: query/fragment/credentials/empty/control characters/% are not allowed
  // Anything outside [A-Za-z0-9._-] is rejected; no hidden percent-decoding or lenient matching is performed.
  return PLUGIN_ID_SEGMENT_PATTERN.test(name) && PLUGIN_ID_SEGMENT_PATTERN.test(marketplace);
}

function parsePluginDestination(destination: string): string | null {
  // The protocol name is case-sensitive: `Plugin://` and `PLUGIN://` are not accepted.
  if (!destination.startsWith(PLUGIN_REFERENCE_SCHEME)) {
    return null;
  }
  const stableId = destination.slice(PLUGIN_REFERENCE_SCHEME.length);
  if (!isValidPluginStableId(stableId)) {
    return null;
  }
  return stableId;
}

function isPluginSchemeDestination(destination: string): boolean {
  // Only destinations that "intend to be the plugin protocol" are counted in the invalid statistics;
  // The text length varies (Plugin:// is also meant to be discarded, but parsing fails, to prevent the label from cheating the statistics.
  return /^plugin:\/\//i.test(destination);
}

export interface ExtractPluginReferencesResult {
  /** References are ordered by the stable ID's first appearance in the original text. */
  references: string[];
  /** Thrown when references exceed the per-round limit (fail closed; callers should note the debug output is truncated). */
  truncatedCount: number;
  /** Count of destinations that intended to be the plugin protocol but were resolved away (unknown previous formats are rejected). */
  invalidCount: number;
}

/**
 * from canonical User text extracted Plugin Reference to ( stable ID).
 * Identity is only from the link destination; Markdown label Not fully involved.
 */
export function extractPluginReferences(input: string): ExtractPluginReferencesResult {
  const references: string[] = [];
  const seen = new Set<string>();
  let truncatedCount = 0;
  let invalidCount = 0;

  MARKDOWN_LINK_PATTERN.lastIndex = 0;
  for (const match of input.matchAll(MARKDOWN_LINK_PATTERN)) {
    const destination = match[1] ?? match[2] ?? "";
    if (!isPluginSchemeDestination(destination)) {
      continue;
    }
    const stableId = parsePluginDestination(destination);
    if (stableId === null) {
      invalidCount++;
      continue;
    }
    if (seen.has(stableId)) {
      continue;
    }
    if (references.length >= MAX_PLUGIN_REFERENCES_PER_TURN) {
      truncatedCount++;
      continue;
    }
    seen.add(stableId);
    references.push(stableId);
  }

  return { references, truncatedCount, invalidCount };
}
