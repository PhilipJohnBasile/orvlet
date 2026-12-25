// Strict parsing of the approval reviewer's reply (specs/approval-reviewer.md). Only whitespace,
// reasoning blocks and a single Markdown code fence around one JSON object are tolerated; anything
// else is invalid and the request escalates to the user.

import {
  approvalReviewerVerdictSchema,
  type ApprovalReviewerVerdict,
} from "@orvlet/shared/approval-reviewer";

export type ApprovalReviewerVerdictParseResult =
  | { readonly ok: true; readonly verdict: ApprovalReviewerVerdict }
  | { readonly ok: false; readonly error: string };

const MAX_REPLY_LENGTH = 20_000;

export function parseApprovalReviewerVerdict(reply: string): ApprovalReviewerVerdictParseResult {
  if (typeof reply !== "string") return { ok: false, error: "reply is not text" };
  if (reply.length > MAX_REPLY_LENGTH) return { ok: false, error: "reply is too long" };
  let text = reply.replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/gi, "").trim();
  const fenced = /^```(?:json)?[ \t]*\n([\s\S]*?)\n?```$/i.exec(text);
  if (fenced) text = fenced[1]!.trim();
  if (!text.startsWith("{") || !text.endsWith("}")) {
    return { ok: false, error: "reply is not a single JSON object" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "reply is not valid JSON" };
  }
  const parsed = approvalReviewerVerdictSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.length ? issue.path.join(".") : "<root>";
    return { ok: false, error: `reply does not match the verdict schema at ${path}` };
  }
  return { ok: true, verdict: parsed.data };
}
