// The two sides of a unified patch for the split inline diff (specs/native-desktop-edges.md,
// "Diff viewer"): context and removed lines on the left, context and added lines on the right, one
// block per hunk separated by an identical gap line on both sides so the blocks stay aligned. Pure.

export interface PatchSplitSides {
  oldText: string;
  newText: string;
  hunks: number;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

export function patchSplitSides(patch: string): PatchSplitSides {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  let hunks = 0;
  let inHunk = false;
  for (const line of patch.replace(/\r\n?/gu, "\n").split("\n")) {
    const header = HUNK_HEADER.exec(line);
    if (header) {
      if (hunks > 0) {
        const gap = `⋯ line ${header[2]}`;
        oldLines.push(gap);
        newLines.push(gap);
      }
      hunks += 1;
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("diff --git") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    const marker = line[0];
    const text = line.slice(1);
    if (marker === "-") oldLines.push(text);
    else if (marker === "+") newLines.push(text);
    else if (marker === " " || line === "") {
      oldLines.push(text);
      newLines.push(text);
    }
  }
  // A trailing empty context line from the final newline of the patch is not content.
  while (oldLines.length > 0 && newLines.length > 0 && oldLines[oldLines.length - 1] === "" && newLines[newLines.length - 1] === "") {
    oldLines.pop();
    newLines.pop();
  }
  return { oldText: oldLines.join("\n"), newText: newLines.join("\n"), hunks };
}
