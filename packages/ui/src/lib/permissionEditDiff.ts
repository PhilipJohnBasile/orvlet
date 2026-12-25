/**
 * Full-file before/after contents for an edit approval, so the permission panel can show the same
 * diff as the side pane (old then new, real line numbers, context lines) instead of a patch built
 * from the edited fragment alone. Pure: the caller reads the current file.
 */

export interface PermissionEditTarget {
  filePath: string;
  /** Returns the new file contents for the current contents, or null when the edit does not apply. */
  apply: (current: string | null) => string | null;
}

function readString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Replaces literally (no `$&` patterns); null when the old text is not in the file. */
export function applyLiteralEdit(
  content: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): string | null {
  if (oldText.length === 0) return null;
  const first = content.indexOf(oldText);
  if (first === -1) return null;
  if (replaceAll) return content.split(oldText).join(newText);
  return content.slice(0, first) + newText + content.slice(first + oldText.length);
}

/** Reads Edit (`old_string`/`new_string`), MultiEdit (`edits`) and Write (`content`) inputs. */
export function readPermissionEditTarget(input: unknown): PermissionEditTarget | null {
  if (!isRecord(input)) return null;
  const filePath = readString(input, ["file_path", "filePath", "path"]);
  if (!filePath) return null;

  const oldText = readString(input, ["old_string", "oldText"]);
  const newText = readString(input, ["new_string", "newText"]);
  if (oldText !== null && newText !== null) {
    const replaceAll = input.replace_all === true || input.replaceAll === true;
    return {
      filePath,
      apply: (current) =>
        current === null ? null : applyLiteralEdit(current, oldText, newText, replaceAll),
    };
  }

  if (Array.isArray(input.edits)) {
    const edits = input.edits.filter(isRecord);
    if (edits.length === 0) return null;
    return {
      filePath,
      apply: (current) => {
        let next = current;
        for (const edit of edits) {
          const editOld = readString(edit, ["old_string", "oldText"]);
          const editNew = readString(edit, ["new_string", "newText"]);
          if (next === null || editOld === null || editNew === null) return null;
          next = applyLiteralEdit(
            next,
            editOld,
            editNew,
            edit.replace_all === true || edit.replaceAll === true,
          );
        }
        return next;
      },
    };
  }

  const content = readString(input, ["content"]);
  if (content !== null) {
    return { filePath, apply: () => content };
  }
  return null;
}

/** Absolute paths are kept; relative ones are resolved against the workspace folder. */
export function resolvePermissionEditPath(filePath: string, workspacePath: string): string {
  if (filePath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(filePath) || !workspacePath) {
    return filePath;
  }
  return `${workspacePath.replace(/[\\/]+$/, "")}/${filePath.replace(/^\.\//, "")}`;
}
