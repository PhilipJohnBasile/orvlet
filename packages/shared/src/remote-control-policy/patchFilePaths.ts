// Files named by an ApplyPatch patch (specs/patch-and-structural-edit-tools.md), for the approval
// prompt's subjects.
const PATCH_FILE_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gmu;

/** Files named by a patch, in order, without duplicates. */
export function patchFilePaths(patchText: string | undefined): string[] {
  if (!patchText) return [];
  const paths: string[] = [];
  for (const match of patchText.matchAll(PATCH_FILE_HEADER)) {
    const path = match[1]!.trim();
    if (path && !paths.includes(path)) paths.push(path);
  }
  return paths;
}
