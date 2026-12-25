import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

export const GITHUB_PULL_REQUEST_WEBHOOK_MAX_BODY_BYTES = 1_048_576;

const DELIVERY_ID = /^[0-9a-f-]{16,64}$/iu;
const REPOSITORY_NAME = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const COMMIT_SHA = /^[0-9a-f]{40,64}$/iu;
const ACCEPTED_ACTIONS = new Set(["opened", "reopened", "synchronize", "ready_for_review"]);

export interface GitHubPullRequestWebhook {
  deliveryId: string;
  action: "opened" | "reopened" | "synchronize" | "ready_for_review";
  repository: {
    fullName: string;
    url: string;
  };
  pullRequest: {
    number: number;
    title: string;
    url: string;
    author: string;
    draft: boolean;
    baseRef: string;
    headRef: string;
    headSha: string;
  };
}

function isAcceptedAction(value: unknown): value is GitHubPullRequestWebhook["action"] {
  return typeof value === "string" && ACCEPTED_ACTIONS.has(value);
}

export type GitHubPullRequestWebhookParseResult =
  | { kind: "pull-request"; event: GitHubPullRequestWebhook }
  | { kind: "ignored"; deliveryId: string; reason: "event" | "action" }
  | { kind: "invalid"; reason: string };

function firstHeader(headers: IncomingHttpHeaders, name: string): string | null {
  const value = headers[name.toLowerCase()];
  return typeof value === "string" ? value.trim() : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== "string" || value.length > max) return null;
  return value;
}

function secureUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2_048) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Verify GitHub's HMAC-SHA256 against the exact request bytes before decoding or parsing them. */
export function verifyGitHubPullRequestWebhookSignature(
  secret: string,
  signature: string | null,
  rawBody: Uint8Array,
): boolean {
  if (secret.length < 32 || !signature || !/^sha256=[0-9a-f]{64}$/iu.test(signature)) return false;
  const expected = Buffer.from(signature.slice("sha256=".length), "hex");
  const actual = createHmac("sha256", secret).update(rawBody).digest();
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Parse the minimum pull-request fields needed to open a review; payload text remains untrusted. */
export function parseGitHubPullRequestWebhook(
  headers: IncomingHttpHeaders,
  rawBody: Uint8Array,
): GitHubPullRequestWebhookParseResult {
  const deliveryId = firstHeader(headers, "x-github-delivery");
  if (!deliveryId || !DELIVERY_ID.test(deliveryId)) return { kind: "invalid", reason: "The GitHub delivery ID is invalid." };

  if (firstHeader(headers, "x-github-event") !== "pull_request") {
    return { kind: "ignored", deliveryId, reason: "event" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(rawBody).toString("utf8")) as unknown;
  } catch {
    return { kind: "invalid", reason: "The GitHub pull-request payload is not valid JSON." };
  }
  const payload = record(parsed);
  const action = payload?.action;
  if (typeof action === "string" && !isAcceptedAction(action)) {
    return { kind: "ignored", deliveryId, reason: "action" };
  }
  if (!isAcceptedAction(action)) {
    return { kind: "invalid", reason: "The GitHub pull-request action is invalid." };
  }

  const repository = record(payload?.repository);
  const pullRequest = record(payload?.pull_request);
  const user = record(pullRequest?.user);
  const base = record(pullRequest?.base);
  const head = record(pullRequest?.head);
  const number = pullRequest?.number;
  const fullName = boundedText(repository?.full_name, 201);
  const repositoryUrl = secureUrl(repository?.html_url);
  const title = boundedText(pullRequest?.title, 2_000);
  const url = secureUrl(pullRequest?.html_url);
  const author = boundedText(user?.login, 100);
  const draft = pullRequest?.draft;
  const baseRef = boundedText(base?.ref, 256);
  const headRef = boundedText(head?.ref, 256);
  const headSha = boundedText(head?.sha, 64);

  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !fullName ||
    !REPOSITORY_NAME.test(fullName) ||
    !repositoryUrl ||
    !title ||
    !url ||
    !author ||
    typeof draft !== "boolean" ||
    !baseRef ||
    !headRef ||
    !headSha ||
    !COMMIT_SHA.test(headSha)
  ) {
    return { kind: "invalid", reason: "The GitHub pull-request payload is missing required fields." };
  }

  return {
    kind: "pull-request",
    event: {
      deliveryId,
      action,
      repository: { fullName, url: repositoryUrl },
      pullRequest: { number, title, url, author, draft, baseRef, headRef, headSha },
    },
  };
}
