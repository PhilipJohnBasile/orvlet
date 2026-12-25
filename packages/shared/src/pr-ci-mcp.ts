// Pure domain helpers for the Agent PR, CI, Stack-Merge & Review-Guide MCP toolkit
// (specs/agent-pr-ci-mcp-tools.md). Zero Node/FS/network I/O; safe in Node, Electron Main, and renderer.
import type { LinkedPullRequest } from "./linked-pull-requests.js";
import { parsePullRequestReference } from "./pull-request-reference.js";

export * from "./pr-ci-mcp-format.js";

const FULL_SHA_RE = /^[0-9a-f]{40,64}$/u;
const EXPECTED_SHA_RE = /^[0-9a-f]{7,64}$/u;

export type ExpectedHeadShaMatchResult =
  | { ok: true; headSha: string }
  | {
      ok: false;
      code: "invalid-sha" | "unknown-head" | "ambiguous-sha" | "head-moved";
      message: string;
    };

/**
 * Verifies `expectedHeadSha` against the live PR head commit SHA.
 * Accepts either the exact full SHA (40-64 hex) or an unambiguous abbreviated SHA prefix (>= 7 hex chars).
 * Always returns the resolved full live SHA so downstream forge APIs pin the exact full commit.
 */
export function matchExpectedHeadSha(input: {
  liveHeadSha: string | null | undefined;
  expectedHeadSha: string;
  otherCandidateShas?: readonly (string | null | undefined)[];
}): ExpectedHeadShaMatchResult {
  const expected = input.expectedHeadSha.trim().toLowerCase();
  if (!EXPECTED_SHA_RE.test(expected)) {
    return {
      ok: false,
      code: "invalid-sha",
      message:
        "expectedHeadSha must be a full commit SHA or an abbreviated commit SHA of at least 7 hex characters.",
    };
  }
  const live = typeof input.liveHeadSha === "string" ? input.liveHeadSha.trim().toLowerCase() : "";
  if (!FULL_SHA_RE.test(live)) {
    return {
      ok: false,
      code: "unknown-head",
      message: "The pull request head commit SHA could not be read from the host.",
    };
  }
  if (expected.length > live.length) {
    return {
      ok: false,
      code: "head-moved",
      message: `Pull request head moved: expected ${expected}, live head is ${live}. Read the pull request again before merging.`,
    };
  }
  const matchesLive = expected.length === live.length ? expected === live : live.startsWith(expected);
  if (!matchesLive) {
    return {
      ok: false,
      code: "head-moved",
      message: `Pull request head moved: expected ${expected}, live head is ${live}. Read the pull request again before merging.`,
    };
  }
  if (expected.length < live.length && input.otherCandidateShas && input.otherCandidateShas.length > 0) {
    const distinctMatches = new Set<string>([live]);
    for (const candidate of input.otherCandidateShas) {
      const normalized = typeof candidate === "string" ? candidate.trim().toLowerCase() : "";
      if (FULL_SHA_RE.test(normalized) && normalized.startsWith(expected)) {
        distinctMatches.add(normalized);
      }
    }
    if (distinctMatches.size > 1) {
      return {
        ok: false,
        code: "ambiguous-sha",
        message: `Abbreviated expectedHeadSha "${expected}" is ambiguous; pass the full headSha from pull_request_read.`,
      };
    }
  }
  return { ok: true, headSha: live };
}

export interface StackPrCandidate {
  number: number;
  state: "open" | "closed" | "merged";
  headRefName: string;
  baseRefName: string;
  headSha?: string | null;
}

export interface OpenPrStackPlan {
  /** Layers to merge, bottom-up, ending at the target PR. */
  merge: StackPrCandidate[];
  /** Open layers above the target PR to retarget and rebase, lowest first. */
  rebase: StackPrCandidate[];
  /** Full chain of open PRs in this stack, bottom-up. */
  chain: StackPrCandidate[];
}

/**
 * Resolves the unambiguous open GitHub PR stack containing `targetNumber`.
 * Returns null if `targetNumber` is not part of a linear chain of at least 2 open PRs.
 */
export function resolveOpenPrStackPlan(
  prs: readonly StackPrCandidate[],
  targetNumber: number,
): OpenPrStackPlan | null {
  const open = prs.filter((pr) => pr.state === "open");
  const parents = new Map<number, StackPrCandidate>();
  const children = new Map<number, StackPrCandidate[]>();
  for (const child of open) {
    const matches = open.filter(
      (parent) =>
        parent.number !== child.number &&
        parent.headRefName !== "" &&
        parent.headRefName === child.baseRefName,
    );
    if (matches.length !== 1) continue;
    const parent = matches[0]!;
    parents.set(child.number, parent);
    children.set(parent.number, [...(children.get(parent.number) ?? []), child]);
  }
  for (const root of open) {
    if (parents.has(root.number)) continue;
    const chain: StackPrCandidate[] = [root];
    const seen = new Set<number>([root.number]);
    let ambiguous = false;
    for (;;) {
      const next = children.get(chain.at(-1)!.number) ?? [];
      if (next.length === 0) break;
      if (next.length !== 1 || seen.has(next[0]!.number)) {
        ambiguous = true;
        break;
      }
      chain.push(next[0]!);
      seen.add(next[0]!.number);
    }
    if (ambiguous || chain.length < 2) continue;
    const index = chain.findIndex((entry) => entry.number === targetNumber);
    if (index >= 0) {
      return {
        merge: chain.slice(0, index + 1),
        rebase: chain.slice(index + 1),
        chain,
      };
    }
  }
  return null;
}

export function normalizeLinkedPrState(
  link: Pick<LinkedPullRequest, "state" | "endedAs">,
): "open" | "closed" | "merged" {
  if (link.state === "settled") return link.endedAs === "closed" ? "closed" : "merged";
  return link.state;
}

export interface ParsedPrTarget {
  host: string;
  owner: string;
  repo: string;
  repository: string;
  number: number;
  url: string;
}

export function parsePrTargetReference(
  input: { url?: string; repository?: string; number?: number; host?: string },
  defaultRepo?: { host: string; owner: string; repo: string } | null,
): { ok: true; value: ParsedPrTarget } | { ok: false; message: string } {
  if (input.url) {
    const parsed = parsePullRequestReference(input.url);
    if (!parsed || parsed.kind !== "full" || !parsed.host) {
      return { ok: false, message: `Invalid pull request URL: ${input.url}` };
    }
    return {
      ok: true,
      value: {
        host: parsed.host.toLowerCase(),
        owner: parsed.owner,
        repo: parsed.repo,
        repository: `${parsed.owner}/${parsed.repo}`,
        number: parsed.number,
        url: `https://${parsed.host.toLowerCase()}/${parsed.owner}/${parsed.repo}/pull/${parsed.number}`,
      },
    };
  }
  if (input.number === undefined) {
    return { ok: false, message: "Pass url, or repository and number (or number for the current project)." };
  }
  const number = Math.trunc(input.number);
  if (!Number.isSafeInteger(number) || number < 1) {
    return { ok: false, message: "Pull request number must be a positive integer." };
  }
  if (input.repository) {
    const parts = input.repository.trim().split("/").filter(Boolean);
    if (parts.length !== 2) {
      return { ok: false, message: `Repository must be owner/repo (got "${input.repository}").` };
    }
    const host = (input.host?.trim() || defaultRepo?.host || "github.com").toLowerCase();
    const [owner, repo] = [parts[0]!, parts[1]!];
    return {
      ok: true,
      value: {
        host,
        owner,
        repo,
        repository: `${owner}/${repo}`,
        number,
        url: `https://${host}/${owner}/${repo}/pull/${number}`,
      },
    };
  }
  if (!defaultRepo) {
    return { ok: false, message: "Pass repository (owner/repo) or open a project with a GitHub remote." };
  }
  const host = (input.host?.trim() || defaultRepo.host).toLowerCase();
  return {
    ok: true,
    value: {
      host,
      owner: defaultRepo.owner,
      repo: defaultRepo.repo,
      repository: `${defaultRepo.owner}/${defaultRepo.repo}`,
      number,
      url: `https://${host}/${defaultRepo.owner}/${defaultRepo.repo}/pull/${number}`,
    },
  };
}
