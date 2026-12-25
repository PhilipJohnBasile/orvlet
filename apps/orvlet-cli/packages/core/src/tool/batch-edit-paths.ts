/** One path list for permission rules, reviewer limits and private/secret file admission. */
export function batchEditPaths(input: unknown): string[] {
  if (!input || typeof input !== "object" || !("edits" in input) || !Array.isArray(input.edits)) return [];
  const paths = new Set<string>();
  for (const edit of input.edits) {
    if (typeof edit?.path === "string" && edit.path.trim()) paths.add(edit.path);
  }
  return [...paths];
}
