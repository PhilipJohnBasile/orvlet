// Remove agent credits when merging (specs/github.md, "Remove agent credits when merging", row 3050).
// Pure: composes the merge or squash commit message Orvlet would send, and strips recognized agent
// co-author trailers and generated-by lines from it. A human co-author is never removed, a name that
// is not a recognized agent identity is kept, and the pull request's own commits are never touched.

/** Agent display names (matched whole, case-insensitive) and mailbox domains/addresses that mark an agent identity. */
const AGENT_NAMES =
  /^(claude(?: code)?|claude (?:opus|sonnet|haiku|fable)[\w .-]*|anthropic|codex|openai codex|chatgpt|github copilot|copilot|copilot swe agent|cursor|cursor agent|gemini|gemini cli|aider(?: \(.*\))?|devin|devin ai|windsurf|cline|orvlet|opencode|amazon q(?: developer)?|jules|junie)$/iu;
const AGENT_EMAILS = new Set([
  "noreply@anthropic.com",
  "noreply@openai.com",
  "cursoragent@cursor.com",
  "noreply@aider.chat",
  "noreply@orvlet.invalid",
  "copilot@github.com",
  "devin-ai-integration[bot]@users.noreply.github.com",
]);
const AGENT_NOREPLY_LOGINS = /^(?:\d+\+)?(?:copilot|claude|codex|cursoragent|devin-ai-integration\[bot\])@users\.noreply\.github\.com$/iu;
const TRAILER = /^\s*co-authored-by:\s*(.*?)\s*<([^<>\s]+)>\s*$/iu;
const GENERATED_BY =
  /^\s*(?:[\p{Extended_Pictographic}️]\s*)?(?:generated|written|made|created)\s+(?:with|by)\s+(?:\[?(?:claude code|claude|codex|chatgpt|openai codex|github copilot|copilot|cursor|gemini(?: cli)?|aider|devin|windsurf|cline|orvlet|opencode|amazon q)\]?)(?:\s*\([^)]*\))?\s*(?:\([^)]*\))?\s*\.?\s*$/iu;

export type MergeCommitMethod = "merge" | "squash";

/** True when the trailer names a recognized agent: a known agent name or a known agent mailbox. */
export function isAgentCoAuthor(name: string, email: string): boolean {
  const address = email.trim().toLowerCase();
  return AGENT_EMAILS.has(address) || AGENT_NOREPLY_LOGINS.test(address) || AGENT_NAMES.test(name.trim());
}

export interface StripAgentCreditsResult {
  message: string;
  /** The exact lines that were removed, in order. */
  removed: string[];
}

/** Drops recognized agent credit lines; keeps every other line, including human co-authors. */
export function stripAgentCredits(message: string): StripAgentCreditsResult {
  const removed: string[] = [];
  const kept: string[] = [];
  for (const line of message.replace(/\r\n/gu, "\n").split("\n")) {
    const trailer = TRAILER.exec(line);
    if ((trailer && isAgentCoAuthor(trailer[1] ?? "", trailer[2] ?? "")) || GENERATED_BY.test(line)) {
      removed.push(line.trim());
    } else {
      kept.push(line);
    }
  }
  // Collapse the blank runs a removed line leaves behind, and trim the ends.
  const text = kept.join("\n").replace(/\n{3,}/gu, "\n\n").replace(/^\n+|\n+$/gu, "");
  return { message: text, removed };
}

export interface MergeMessageCommit {
  headline: string;
  body: string;
}

export interface ComposedMergeMessage {
  subject: string;
  body: string;
}

/**
 * The message a merge or squash would carry, composed from the pull request (a documented approximation
 * of GitHub's defaults: a merge commit titled `Merge pull request #N from <head>` with the PR title as
 * body; a squash titled `<title> (#N)` whose body is the commit message of a single commit or a `*` list
 * of several, with every distinct co-author trailer at the end).
 */
export function composeMergeCommitMessage(input: {
  method: MergeCommitMethod;
  number: number;
  title: string;
  headRef: string;
  owner: string;
  commits: readonly MergeMessageCommit[];
}): ComposedMergeMessage {
  if (input.method === "merge") {
    return { subject: `Merge pull request #${input.number} from ${input.owner}/${input.headRef}`, body: input.title.trim() };
  }
  const blocks =
    input.commits.length === 1
      ? [input.commits[0]!.body.trim()]
      : input.commits.map((commit) => [`* ${commit.headline.trim()}`, commit.body.trim()].filter(Boolean).join("\n\n"));
  const body = blocks.filter(Boolean).join("\n\n");
  return { subject: `${input.title.trim()} (#${input.number})`, body };
}

/** The composed message with agent credits removed, and what was removed. */
export function messageWithoutAgentCredits(message: ComposedMergeMessage): {
  message: ComposedMergeMessage;
  removed: string[];
} {
  const stripped = stripAgentCredits(message.body);
  const subject = stripAgentCredits(message.subject);
  return {
    message: { subject: subject.message || message.subject, body: stripped.message },
    removed: [...subject.removed, ...stripped.removed],
  };
}
