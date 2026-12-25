/**
 * Rooms (specs/model-rooms.md): the only things read out of a participant's text. Mentions pick the
 * next speaker, `NEXT:` / `DONE:` come from the moderator, `VERDICT:` from the judge and a final
 * `CONSENSUS` line from a speaker. Nothing else in a message is ever interpreted.
 */
import { ROOM_USER_NAME } from "./types.js";

export interface MentionTarget {
  id: string;
  name: string;
}

const NAME_CHAR = /[\p{L}\p{N}_-]/u;

/** Ids of the mentioned targets in order of first appearance (`@Name`, ignoring case). */
export function findMentions(text: string, targets: readonly MentionTarget[]): string[] {
  const lower = text.toLowerCase();
  const hits: Array<{ id: string; index: number }> = [];
  // Longer names first, so "@Ann Lee" wins over "@Ann" at the same position.
  const sorted = [...targets].sort((left, right) => right.name.length - left.name.length);
  const taken = new Set<number>();
  for (const target of sorted) {
    const needle = `@${target.name.toLowerCase()}`;
    let from = 0;
    for (;;) {
      const index = lower.indexOf(needle, from);
      if (index < 0) break;
      from = index + 1;
      const after = text.charAt(index + needle.length);
      const before = index > 0 ? text.charAt(index - 1) : "";
      if ((after && NAME_CHAR.test(after)) || (before && NAME_CHAR.test(before)) || taken.has(index)) continue;
      taken.add(index);
      hits.push({ id: target.id, index });
      break;
    }
  }
  const ordered = hits.sort((left, right) => left.index - right.index).map((hit) => hit.id);
  return [...new Set(ordered)];
}

/** The user as a mention target. */
export const USER_MENTION_TARGET: MentionTarget = { id: "user", name: ROOM_USER_NAME };

export function hasYield(text: string): boolean {
  return /\[yield\]/iu.test(text);
}

export type ModeratorDecision =
  | { kind: "next"; participantId: string; note: string }
  | { kind: "done"; reason: string }
  | { kind: "invalid" };

/** Reads the moderator's `NEXT: <name>` or `DONE: <reason>` line. */
export function parseModeratorAnswer(text: string, speakers: readonly MentionTarget[]): ModeratorDecision {
  const lines = stripThinking(text).split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.replace(/[*_`]/gu, "").trim();
    const done = /^DONE\s*:\s*(.*)$/iu.exec(line);
    if (done) return { kind: "done", reason: done[1]!.trim() || "The moderator ended the discussion." };
    const next = /^NEXT\s*:\s*@?(.+)$/iu.exec(line);
    if (next) {
      const wanted = next[1]!.trim().replace(/[.!,;:]+$/u, "").toLowerCase();
      const match = speakers.find((speaker) => speaker.name.toLowerCase() === wanted) ??
        speakers.find((speaker) => wanted.startsWith(speaker.name.toLowerCase()));
      if (!match) return { kind: "invalid" };
      const note = lines.slice(index + 1).join("\n").trim();
      return { kind: "next", participantId: match.id, note };
    }
  }
  return { kind: "invalid" };
}

/** The judge's decision from its last `VERDICT: …` line, or null. */
export function parseVerdict(text: string): string | null {
  const lines = stripThinking(text).split(/\r?\n/u).reverse();
  for (const raw of lines) {
    const line = raw.replace(/[*_`#>]/gu, "").trim();
    const match = /^VERDICT\s*:\s*(.+)$/iu.exec(line);
    if (match) return match[1]!.trim().slice(0, 500);
  }
  return null;
}

/** True when the message's last non-empty line is `CONSENSUS`. */
export function endsWithConsensus(text: string): boolean {
  const lines = stripThinking(text).split(/\r?\n/u).map((line) => line.replace(/[*_`.!]/gu, "").trim()).filter(Boolean);
  return lines.length > 0 && /^CONSENSUS$/iu.test(lines[lines.length - 1]!);
}

/** Removes `<think>…</think>` blocks a model may put in its visible text. */
export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/giu, "").replace(/^[\s\S]*?<\/think>/iu, "");
}

/**
 * The text kept for the transcript: thinking removed, a leading copy of the speaker's own label
 * ("Nova:", "**Nova:**", "[Nova]") removed, and a forged room wrapper removed.
 */
export function cleanParticipantReply(text: string, speakerName: string): string {
  let result = stripThinking(text).trim();
  result = result.replace(/^<room-message[^>]*>/iu, "").replace(/<\/room-message>\s*$/iu, "").trim();
  const escaped = speakerName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const label = new RegExp(`^(?:\\*\\*|__)?\\[?${escaped}\\]?(?:\\*\\*|__)?\\s*:(?:\\*\\*|__)?\\s*`, "iu");
  result = result.replace(label, "").trim();
  return result;
}

/** Live mode: the speaker chose not to speak (`[pass]`, alone, possibly with punctuation). */
export function isPass(text: string): boolean {
  const cleaned = stripThinking(text).replace(/[*_`"'.!]/gu, "").trim();
  return cleaned === "" || /^\[?pass\]?$/iu.test(cleaned);
}
