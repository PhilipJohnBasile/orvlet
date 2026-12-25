// Files in a room (specs/bot-rooms.md, "Files in a room"): a chosen text file is read in the window and either saved to
// the room as a shared document (limit 20,000 characters) or attached to one message (limit: what fits in the message).
export const ROOM_DOCUMENT_CONTENT_MAX = 20_000;
export const ROOM_MESSAGE_MAX = 8_000;

export type RoomFileText = { ok: true; name: string; text: string } | { ok: false; reason: string };

/** Reads a text file; binary content (NUL bytes) and over-long text are refused with a reason shown to the user. */
export async function readRoomFileText(file: Pick<File, "name" | "size" | "text">, maxChars: number): Promise<RoomFileText> {
  if (file.size > maxChars * 4) return { ok: false, reason: `${file.name} is too large to share here (limit ${maxChars.toLocaleString("en-US")} characters).` };
  const text = await file.text();
  if (text.includes("\u0000")) return { ok: false, reason: `${file.name} is not a text file; only text files can be shared in a room.` };
  if (text.length > maxChars) return { ok: false, reason: `${file.name} has ${text.length.toLocaleString("en-US")} characters; the limit is ${maxChars.toLocaleString("en-US")}.` };
  return { ok: true, name: file.name, text };
}

/** The block a message carries for an attached file. */
export function attachedFileBlock(name: string, text: string): string {
  return `[Attached file: ${name}]\n${text}\n[End of ${name}]`;
}
