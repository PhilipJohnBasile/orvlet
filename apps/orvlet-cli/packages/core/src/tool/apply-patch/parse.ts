// Parser for the structured patch format of ApplyPatch (specs/patch-and-structural-edit-tools.md).
// Pure: no file access. Orvlet's own implementation of the publicly documented format.

export type PatchHunkLineKind = "context" | "remove" | "add";

export interface PatchHunkLine {
  kind: PatchHunkLineKind;
  text: string;
}

export interface PatchHunk {
  /** `@@ <anchor>` lines, outermost first; empty for a bare `@@` or an implicit first hunk. */
  anchors: string[];
  lines: PatchHunkLine[];
  /** `*** End of File` followed the hunk: it must match at the end of the file. */
  endOfFile: boolean;
}

export type PatchOperation =
  | { type: "add"; path: string; content: string }
  | { type: "delete"; path: string }
  | { type: "update"; path: string; movePath?: string; hunks: PatchHunk[] };

export class PatchParseError extends Error {
  constructor(
    message: string,
    /** 1-based line of the patch text, when known. */
    readonly line?: number,
  ) {
    super(line === undefined ? message : `${message} (patch line ${line})`);
    this.name = "PatchParseError";
  }
}

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const ADD = "*** Add File: ";
const DELETE = "*** Delete File: ";
const UPDATE = "*** Update File: ";
const MOVE = "*** Move to: ";
const END_OF_FILE = "*** End of File";

/**
 * Removes a shell heredoc wrapper (`apply_patch <<'EOF'` … `EOF`) and surrounding blank lines, which
 * models trained on the shell form sometimes send as the tool argument.
 */
export function unwrapPatchText(text: string): string {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  while (lines.length > 0 && lines[0]!.trim() === "") lines.shift();
  while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop();
  const first = lines[0]?.trim() ?? "";
  const heredoc = /^(?:\S*apply_patch\s+)?(?:cat\s+)?<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*$/u.exec(first);
  if (heredoc && lines.length >= 2 && lines.at(-1)!.trim() === heredoc[1]) {
    return lines.slice(1, -1).join("\n");
  }
  return lines.join("\n");
}

function isFileHeader(line: string): boolean {
  return line.startsWith(ADD) || line.startsWith(DELETE) || line.startsWith(UPDATE) || line.trim() === END;
}

function readPath(line: string, prefix: string, lineNumber: number): string {
  const path = line.slice(prefix.length).trim();
  if (!path) throw new PatchParseError(`Missing path after "${prefix.trim()}"`, lineNumber);
  return path;
}

/** Parses a whole patch. Throws {@link PatchParseError} with the offending line. */
export function parsePatch(rawText: string): PatchOperation[] {
  const lines = unwrapPatchText(rawText).split("\n");
  if (lines.length === 0 || lines[0]!.trim() !== BEGIN) {
    throw new PatchParseError(`The patch must start with "${BEGIN}"`, 1);
  }
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === END);
  if (endIndex === -1) throw new PatchParseError(`The patch must end with "${END}"`, lines.length);

  const operations: PatchOperation[] = [];
  let index = 1;
  while (index < endIndex) {
    const line = lines[index]!;
    const lineNumber = index + 1;
    if (line.trim() === "") {
      index += 1;
      continue;
    }
    if (line.startsWith(ADD)) {
      const path = readPath(line, ADD, lineNumber);
      index += 1;
      const content: string[] = [];
      while (index < endIndex && !isFileHeader(lines[index]!)) {
        const body = lines[index]!;
        if (!body.startsWith("+")) {
          throw new PatchParseError(`Every line of an added file must start with "+"`, index + 1);
        }
        content.push(body.slice(1));
        index += 1;
      }
      operations.push({ type: "add", path, content: content.length > 0 ? `${content.join("\n")}\n` : "" });
      continue;
    }
    if (line.startsWith(DELETE)) {
      operations.push({ type: "delete", path: readPath(line, DELETE, lineNumber) });
      index += 1;
      continue;
    }
    if (line.startsWith(UPDATE)) {
      const path = readPath(line, UPDATE, lineNumber);
      index += 1;
      let movePath: string | undefined;
      if (index < endIndex && lines[index]!.startsWith(MOVE)) {
        movePath = readPath(lines[index]!, MOVE, index + 1);
        index += 1;
      }
      const parsed = parseHunks(lines, index, endIndex);
      index = parsed.next;
      if (parsed.hunks.length === 0 && movePath === undefined) {
        throw new PatchParseError(`"${UPDATE.trim()} ${path}" has no changes`, lineNumber);
      }
      operations.push({ type: "update", path, ...(movePath === undefined ? {} : { movePath }), hunks: parsed.hunks });
      continue;
    }
    throw new PatchParseError(
      `Expected "${ADD.trim()}", "${UPDATE.trim()}", "${DELETE.trim()}" or "${END}", found "${line.slice(0, 80)}"`,
      lineNumber,
    );
  }
  return operations;
}

function parseHunks(lines: string[], start: number, end: number): { hunks: PatchHunk[]; next: number } {
  const hunks: PatchHunk[] = [];
  let current: PatchHunk | undefined;
  let index = start;
  const finish = () => {
    if (!current) return;
    // Blank lines between the last hunk and the next file header are layout, not context.
    while (current.lines.length > 0 && current.lines.at(-1)!.kind === "context" && current.lines.at(-1)!.text === "") {
      current.lines.pop();
    }
    if (current.lines.length === 0) {
      throw new PatchParseError("A hunk has no lines", index + 1);
    }
    if (!current.lines.some((line) => line.kind !== "context")) {
      throw new PatchParseError("A hunk has no added or removed lines", index + 1);
    }
    hunks.push(current);
    current = undefined;
  };
  while (index < end) {
    const line = lines[index]!;
    if (isFileHeader(line)) break;
    if (line.startsWith("@@")) {
      const anchor = line.replace(/^@@+/u, "").replace(/@@+\s*$/u, "").trim();
      // Stacked `@@` lines before any body line narrow the same hunk (class, then method).
      if (!current || current.lines.length > 0) {
        finish();
        current = { anchors: [], lines: [], endOfFile: false };
      }
      if (anchor) current.anchors.push(anchor);
      index += 1;
      continue;
    }
    if (line.trim() === END_OF_FILE) {
      if (!current) throw new PatchParseError(`"${END_OF_FILE}" must follow a hunk`, index + 1);
      current.endOfFile = true;
      finish();
      index += 1;
      continue;
    }
    current ??= { anchors: [], lines: [], endOfFile: false };
    const marker = line[0];
    if (marker === " ") current.lines.push({ kind: "context", text: line.slice(1) });
    else if (marker === "-") current.lines.push({ kind: "remove", text: line.slice(1) });
    else if (marker === "+") current.lines.push({ kind: "add", text: line.slice(1) });
    else if (line === "") current.lines.push({ kind: "context", text: "" });
    else {
      throw new PatchParseError(
        `Hunk lines must start with " ", "-" or "+"; found "${line.slice(0, 80)}"`,
        index + 1,
      );
    }
    index += 1;
  }
  finish();
  return { hunks, next: index };
}

/** Every path a patch names (sources, then move destinations), in order. */
export function patchOperationPaths(operations: readonly PatchOperation[]): string[] {
  const paths: string[] = [];
  for (const operation of operations) {
    paths.push(operation.path);
    if (operation.type === "update" && operation.movePath !== undefined) paths.push(operation.movePath);
  }
  return paths;
}

/**
 * Paths named by a patch, for permission checks that must not depend on the patch being valid:
 * the parsed paths when it parses, otherwise every file header line that looks like one.
 */
export function listPatchPathsLenient(text: string): string[] {
  try {
    return patchOperationPaths(parsePatch(text));
  } catch {
    const paths: string[] = [];
    for (const line of unwrapPatchText(text).split("\n")) {
      for (const prefix of [ADD, DELETE, UPDATE, MOVE]) {
        if (line.startsWith(prefix)) {
          const path = line.slice(prefix.length).trim();
          if (path) paths.push(path);
        }
      }
    }
    return paths;
  }
}
