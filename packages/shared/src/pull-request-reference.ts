// Pull request references and the pull requests a task created (specs/session-pull-request-links.md).
// Pure: no I/O. A reference is what a user pastes into a resume picker or a search box; a link is a
// pull request a task created with `gh pr create`.
import { z } from "zod";

export interface PullRequestLink {
  /** Host of the forge, for example `github.com` or a GitHub Enterprise host; lowercase. */
  host: string;
  owner: string;
  repo: string;
  number: number;
  /** The pull request's web address, `https://<host>/<owner>/<repo>/pull/<number>`. */
  url: string;
}

export const pullRequestLinkSchema = z
  .object({
    host: z.string().min(1).max(255),
    owner: z.string().min(1).max(100),
    repo: z.string().min(1).max(100),
    number: z.number().int().positive().max(10_000_000),
    url: z.string().min(1).max(600),
  });

export type PullRequestReference =
  /** A full address or `owner/repo#12`: identifies one pull request. */
  | { kind: "full"; host?: string; owner: string; repo: string; number: number }
  /** `#12`, `12` or `PR 12`: the number alone; the repository comes from where it is looked up. */
  | { kind: "number"; number: number };

const NAME = "[A-Za-z0-9_.-]{1,100}";
const URL_PATTERN = new RegExp(`^https?://([A-Za-z0-9.-]{1,255})(?::\\d{1,5})?/(${NAME})/(${NAME})/pull/(\\d{1,8})(?:[/?#].*)?$`);
const SHORT_PATTERN = new RegExp(`^(${NAME})/(${NAME})#(\\d{1,8})$`);
const NUMBER_PATTERN = /^(?:pr\s*)?#?(\d{1,8})$/iu;
const URL_IN_TEXT = new RegExp(`https?://[A-Za-z0-9.-]{1,255}(?::\\d{1,5})?/${NAME}/${NAME}/pull/\\d{1,8}(?![\\w/])`, "gu");

/** Reads what a user pasted: a pull request address, `owner/repo#12` or a number. Anything else is undefined. */
export function parsePullRequestReference(text: string): PullRequestReference | undefined {
  const value = text.trim();
  if (!value || value.length > 700) return undefined;
  const fromUrl = URL_PATTERN.exec(value);
  if (fromUrl) {
    const number = Number(fromUrl[4]);
    return number > 0 ? { kind: "full", host: fromUrl[1]!.toLowerCase(), owner: fromUrl[2]!, repo: fromUrl[3]!, number } : undefined;
  }
  const fromShort = SHORT_PATTERN.exec(value);
  if (fromShort) {
    const number = Number(fromShort[3]);
    return number > 0 ? { kind: "full", owner: fromShort[1]!, repo: fromShort[2]!, number } : undefined;
  }
  const fromNumber = NUMBER_PATTERN.exec(value);
  if (fromNumber) {
    const number = Number(fromNumber[1]);
    return number > 0 ? { kind: "number", number } : undefined;
  }
  return undefined;
}

export function pullRequestLinkFromUrl(url: string): PullRequestLink | undefined {
  const reference = parsePullRequestReference(url);
  if (reference?.kind !== "full" || !reference.host) return undefined;
  return {
    host: reference.host,
    owner: reference.owner,
    repo: reference.repo,
    number: reference.number,
    url: `https://${reference.host}/${reference.owner}/${reference.repo}/pull/${reference.number}`,
  };
}

/** Does a stored link answer this reference? Host is compared only when the reference names one. */
export function pullRequestLinkMatches(link: PullRequestLink, reference: PullRequestReference): boolean {
  if (link.number !== reference.number) return false;
  if (reference.kind === "number") return true;
  if (reference.host && reference.host.toLowerCase() !== link.host.toLowerCase()) return false;
  return reference.owner.toLowerCase() === link.owner.toLowerCase() && reference.repo.toLowerCase() === link.repo.toLowerCase();
}

/** The short label shown for a link: `owner/repo#12`. */
export function formatPullRequestLink(link: PullRequestLink): string {
  return `${link.owner}/${link.repo}#${link.number}`;
}

// `gh pr create`, optionally with global-looking flags before the subcommand, anywhere in a command line.
const GH_PR_CREATE = /(?:^|[\s;&|(`])(?:[^\s;&|()`]*\/)?gh\s+(?:(?:-R|--repo)\s+\S+\s+)*pr\s+create(?=\s|$|[;&|)])/u;

/**
 * The pull request a Bash tool call created: the command runs `gh pr create` and its output ends with
 * the pull request address that command prints. A command that only mentions an address, or a failed
 * run with no address in its output, creates no link.
 */
export function detectCreatedPullRequest(command: string, output: string): PullRequestLink | undefined {
  if (!GH_PR_CREATE.test(command)) return undefined;
  const addresses = output.match(URL_IN_TEXT);
  const last = addresses?.at(-1);
  return last ? pullRequestLinkFromUrl(last) : undefined;
}

/** Session entry type that records a created pull request (session store, `runtime/` namespace). */
export const SESSION_ENTRY_PULL_REQUEST_LINK = "runtime/pull_request_link" as const;

const MAX_LINKS_PER_TASK = 20;

/**
 * The pull requests the Bash calls of a conversation created, in order, without repeats (at most 20).
 * Reads only completed Bash tool parts, the same rule as `detectCreatedPullRequest`.
 */
export function collectCreatedPullRequests(
  messages: ReadonlyArray<{
    parts: ReadonlyArray<{ type: string; tool?: string; state?: { status?: string; input?: unknown; output?: unknown } }>;
  }>,
): PullRequestLink[] {
  const links = new Map<string, PullRequestLink>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "tool" || part.tool !== "Bash" || part.state?.status !== "completed") continue;
      const command = (part.state.input as { command?: unknown } | undefined)?.command;
      if (typeof command !== "string" || typeof part.state.output !== "string") continue;
      const link = detectCreatedPullRequest(command, part.state.output);
      if (link && !links.has(link.url) && links.size < MAX_LINKS_PER_TASK) links.set(link.url, link);
    }
  }
  return [...links.values()];
}
