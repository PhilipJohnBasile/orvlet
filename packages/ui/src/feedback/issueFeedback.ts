// Prefilled GitHub issue for Feedback… (specs/issue-feedback.md). Pure: builds the redacted text and
// the URL the user's browser opens; nothing is sent by Orvlet.
import { redactSecretTextWithCount } from "@orvlet/shared/secret-text-redaction";

export const ISSUE_NEW_URL = "https://github.com/PhilipJohnBasile/orvlet/issues/new";
export const ISSUE_URL_MAX_CHARS = 7_000;
const CUT_NOTE = "\n\n(The description was cut to fit the link. Add the rest on GitHub.)";

export interface FeedbackSystemInfo {
  version?: string;
  build?: string;
  electron?: string;
  chromium?: string;
}

export interface IssueDraft {
  title: string;
  body: string;
  includeSystemDetails: boolean;
  system: FeedbackSystemInfo;
}

export interface IssuePreview {
  title: string;
  body: string;
  redactions: number;
  url: string;
  cut: boolean;
}

export function systemDetailsBlock(system: FeedbackSystemInfo): string {
  const lines = [
    `- Orvlet: ${system.version ?? "unknown"}${system.build ? ` (${system.build.slice(0, 12)})` : ""}`,
    "- Platform: macOS, Apple silicon",
  ];
  if (system.electron) lines.push(`- Electron: ${system.electron}`);
  if (system.chromium) lines.push(`- Chromium: ${system.chromium}`);
  return `### System\n${lines.join("\n")}`;
}

/** Drops lone surrogates so encoding never throws (a cut or pasted text may split a pair). */
function wellFormed(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

function issueUrl(title: string, body: string): string {
  return `${ISSUE_NEW_URL}?title=${encodeURIComponent(wellFormed(title))}&body=${encodeURIComponent(wellFormed(body))}`;
}

/** Cuts at a code point boundary: never between the two halves of a surrogate pair. */
function cutAt(text: string, length: number): string {
  const code = text.charCodeAt(length - 1);
  return code >= 0xd800 && code <= 0xdbff ? text.slice(0, length - 1) : text.slice(0, length);
}

export function buildIssuePreview(draft: IssueDraft): IssuePreview {
  const title = redactSecretTextWithCount(cutAt(draft.title.trim(), 200), { emails: true });
  const parts = [draft.body.trim()];
  if (draft.includeSystemDetails) parts.push(systemDetailsBlock(draft.system));
  const body = redactSecretTextWithCount(parts.filter(Boolean).join("\n\n"), { emails: true });
  let text = body.text;
  let cut = false;
  if (issueUrl(title.text, text).length > ISSUE_URL_MAX_CHARS) {
    cut = true;
    let low = 0;
    let high = text.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (issueUrl(title.text, cutAt(text, middle) + CUT_NOTE).length <= ISSUE_URL_MAX_CHARS) low = middle;
      else high = middle - 1;
    }
    text = cutAt(text, low) + CUT_NOTE;
  }
  return {
    title: title.text,
    body: text,
    redactions: title.redactions + body.redactions,
    url: issueUrl(title.text, text),
    cut,
  };
}
