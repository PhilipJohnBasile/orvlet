// File mention modes in the runtime (specs/file-mention-modes.md): `[name](file-contents://path)` and
// `file-summary://` links become references the composer context attaches at turn start.
import { parseFileMentionDestination, refuseContentsPath } from "@orvlet/shared";

export type FileMentionReference = { kind: "fileMention"; index: number; mode: "contents" | "summary"; path: string };

export const FILE_MENTION_CONTENTS_CHARS = 30_000;
const FILE_MENTION_LINK = /\[(?:\\.|[^\\\]])*\]\((file-(?:contents|summary):\/\/[^)\s]+)\)/gu;
export const FILE_MENTION_TEXT_PATTERN = /file-(?:contents|summary):\/\//u;

/** The file mention links in the text, and the text with them blanked so later passes skip them. */
export function parseFileMentionLinks(text: string, masked: string, references: { push(...items: FileMentionReference[]): unknown }): string {
  for (const match of text.matchAll(FILE_MENTION_LINK)) {
    const parsed = parseFileMentionDestination(match[1]!);
    const index = match.index ?? 0;
    masked = `${masked.slice(0, index)}${" ".repeat(match[0].length)}${masked.slice(index + match[0].length)}`;
    if (parsed) references.push({ kind: "fileMention", index, mode: parsed.mode, path: parsed.relativePath });
  }
  return masked;
}

/** The note that replaces the file when the mention cannot be attached, or undefined. */
export function fileMentionRefusal(reference: { kind: string }): string | undefined {
  if (reference.kind !== "fileMention") return undefined;
  return (reference as FileMentionReference).mode === "summary"
    ? "Not attached: no local summary was written before the message was sent, so the file was not read either."
    : refuseContentsPath((reference as FileMentionReference).path)?.message;
}

export function capFileMentionText(text: string, marker: string, kind: string): string {
  return kind === "fileMention" && text.length > FILE_MENTION_CONTENTS_CHARS ? `${text.slice(0, FILE_MENTION_CONTENTS_CHARS)}${marker}` : text;
}

export function fileMentionToolCall(reference: FileMentionReference): { name: string; input: Record<string, unknown>; label: string } {
  const what = reference.mode === "summary" ? "Summary" : "Contents";
  return { name: "Read", input: { file_path: reference.path }, label: `${what} of ${reference.path} (the mention is set to ${reference.mode})` };
}
