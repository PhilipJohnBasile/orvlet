// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Verdicts and replies for pull request review comments (specs/review-verdicts.md): after the agent has addressed the
// comments, each one gets a verdict (apply, push back, clarify) and a reply that the user reads before anything is posted.
// Pure: parsing the agent's answer, the prompt that asks for it, the completeness check and the per-PR record.
import type { GitHubReviewComment } from "@orvlet/shared";

export type ReviewVerdict = "apply" | "push-back" | "clarify";
export const REVIEW_VERDICTS: readonly ReviewVerdict[] = ["apply", "push-back", "clarify"];
export const REVIEW_VERDICT_LABELS: Record<ReviewVerdict, string> = { apply: "Apply", "push-back": "Push back", clarify: "Clarify" };

export interface ReviewVerdictEntry {
  verdict: ReviewVerdict | null;
  reply: string;
  /** ISO time the reply was posted; a posted entry is not posted again. */
  postedAt?: string;
}

export type ReviewVerdictRecord = Record<string, ReviewVerdictEntry>;

/** Appended to the composer so the agent ends its answer with one line per comment. */
export function verdictRequestPrompt(comments: readonly GitHubReviewComment[]): string {
  const ids = comments.map((comment) => `#${comment.id}`).join(", ");
  return [
    "When you have addressed these pull request review comments, end your answer with exactly one line per comment (",
    `${ids}`,
    "), in this form:",
    "#<comment id> apply|push back|clarify: <the reply to post in that thread>",
    "Use apply when you changed the code as asked, push back when you disagree (say why), and clarify when you need the reviewer to say more.",
    "Do not post anything yourself: I will read the replies first.",
  ].join(" ");
}

const LINE = /^\s*#?(\d{1,15})\s+(apply|push[ -]back|clarify)\s*[:\-–—]\s*(.+)$/iu;

/** Reads `#<id> <verdict>: <reply>` lines from the agent's answer; unknown ids and other lines are ignored. */
export function parseAgentVerdicts(text: string, comments: readonly GitHubReviewComment[]): ReviewVerdictRecord {
  const known = new Set(comments.map((comment) => String(comment.id)));
  const record: ReviewVerdictRecord = {};
  for (const line of text.split(/\r?\n/u)) {
    const match = LINE.exec(line);
    if (!match || !known.has(match[1]!)) continue;
    const word = match[2]!.toLowerCase().replace(" ", "-");
    record[match[1]!] = { verdict: word as ReviewVerdict, reply: match[3]!.trim() };
  }
  return record;
}

/** Every unposted thread needs a verdict and a reply before anything can be posted. */
export function repliesReadyToPost(comments: readonly GitHubReviewComment[], record: ReviewVerdictRecord): { ok: true; pending: GitHubReviewComment[] } | { ok: false; missing: number[] } {
  const missing: number[] = [];
  const pending: GitHubReviewComment[] = [];
  for (const comment of comments) {
    const entry = record[String(comment.id)];
    if (entry?.postedAt) continue;
    if (!entry || entry.verdict === null || !entry.reply.trim()) missing.push(comment.id);
    else pending.push(comment);
  }
  return missing.length > 0 || pending.length === 0 ? { ok: false, missing } : { ok: true, pending };
}

type RecordStorage = Pick<Storage, "getItem" | "setItem">;
const key = (project: string, pullRequest: number) => `orvlet.review-verdicts:${project}:${pullRequest}`;

export function loadVerdictRecord(storage: RecordStorage | null, project: string, pullRequest: number): ReviewVerdictRecord {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(key(project, pullRequest)) ?? "null");
    if (typeof raw !== "object" || raw === null) return {};
    const record: ReviewVerdictRecord = {};
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null) continue;
      const { verdict, reply, postedAt } = value as Record<string, unknown>;
      record[id] = {
        verdict: typeof verdict === "string" && (REVIEW_VERDICTS as readonly string[]).includes(verdict) ? (verdict as ReviewVerdict) : null,
        reply: typeof reply === "string" ? reply.slice(0, 20_000) : "",
        ...(typeof postedAt === "string" ? { postedAt } : {}),
      };
    }
    return record;
  } catch {
    return {};
  }
}

export function saveVerdictRecord(storage: RecordStorage | null, project: string, pullRequest: number, record: ReviewVerdictRecord): void {
  try {
    storage?.setItem(key(project, pullRequest), JSON.stringify(record));
  } catch {
    // Blocked storage: the record lives only while the pane is open.
  }
}
