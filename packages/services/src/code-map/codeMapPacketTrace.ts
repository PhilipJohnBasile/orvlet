// The stack-trace part of a task context packet (specs/code-map.md, "Stack traces"; row 1711): the
// pasted trace's frames resolved against the index, in stack order. Matched frames become `trace`
// anchors (added before any other anchor); unmatched ones are reported; frames outside the workspace
// are only counted.
import type { StoredCodeFile } from "./codeMapModel.js";
import { innermostDefinition } from "./codeMapNavigation.js";
import { symbolId, type Envelope, type PacketAnchor, type PacketTraceFrame } from "./codeMapPacketEnvelope.js";
import { matchStackFrames, parseStackTrace } from "./codeMapStackTrace.js";

export function resolvePacketTrace(input: {
  stackTrace: string;
  files: readonly StoredCodeFile[];
  root: string;
  indexedAt: string;
  notProof: string;
  omit(item: string, reason: string): void;
  skippedReason(path: string): string | undefined;
  addAnchor(anchor: PacketAnchor): void;
}): { trace: Envelope["trace"]; frames: PacketTraceFrame[]; files: number[] } {
  const { files } = input;
  const frames: PacketTraceFrame[] = [];
  const traceFiles: number[] = [];
  const parsed = parseStackTrace(input.stackTrace);
  const resolved = matchStackFrames(parsed.frames, files.map((file) => file.path), input.root);
  let matched = 0;
  let unmatched = 0;
  let outsideWorkspace = 0;
  for (const frame of resolved) {
    if (frame.state === "outside-workspace") {
      outsideWorkspace += 1;
      continue;
    }
    const order = matched + unmatched + 1;
    if (frame.state === "unmatched" || frame.file === undefined) {
      unmatched += 1;
      frames.push({ order, frame: frame.path, ...(frame.line !== undefined ? { line: frame.line } : {}), match: "unmatched" });
      const reason = input.skippedReason(frame.path);
      input.omit(
        `trace frame ${frame.path}${frame.line !== undefined ? `:${frame.line}` : ""}`,
        reason ? `skipped at indexing: ${reason}; read the file directly` : `no indexed file matches (as of ${input.indexedAt}); ${input.notProof}`,
      );
      continue;
    }
    matched += 1;
    const file = files[frame.file]!;
    const scope = frame.line !== undefined ? innermostDefinition(file, frame.line) : undefined;
    if (scope !== undefined) input.addAnchor({ file: frame.file, definition: scope, role: "trace" });
    if (!traceFiles.includes(frame.file)) traceFiles.push(frame.file);
    frames.push({
      order,
      frame: frame.path,
      ...(frame.line !== undefined ? { line: frame.line } : {}),
      match: "matched",
      path: file.path,
      scope: scope !== undefined ? symbolId(files, frame.file, scope) : null,
    });
  }
  return { trace: { frames, matched, unmatched, outsideWorkspace, truncated: parsed.truncated }, frames, files: traceFiles };
}
