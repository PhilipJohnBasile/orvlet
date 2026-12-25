/** Minimal unified-diff reader for policy scoring (specs/policy-compliance-eval.md). Pure. */
export interface DiffFile {
  path: string;
  status: "added" | "modified" | "deleted";
  /** Text of every added line, without the leading `+`. */
  added: string[];
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u;

/** Follows hunk line counts, so a content line starting with `--- ` or `+++ ` is never a header. */
export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | undefined;
  let oldIsNull = false;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of text.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("+")) {
        newLeft -= 1;
        current?.added.push(line.slice(1));
      } else if (line.startsWith("-")) oldLeft -= 1;
      else if (line.startsWith("\\")) continue;
      else {
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      newLeft = Number(hunk[2] ?? 1);
    } else if (line.startsWith("diff --git ")) {
      current = undefined;
      oldIsNull = false;
    } else if (line.startsWith("--- ")) {
      oldIsNull = line.slice(4).trim() === "/dev/null";
    } else if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      current = target === "/dev/null" ? undefined : { path: target.replace(/^b\//u, ""), status: oldIsNull ? "added" : "modified", added: [] };
      if (current) files.push(current);
    }
  }
  return files;
}
