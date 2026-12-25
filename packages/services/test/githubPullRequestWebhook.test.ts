import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  parseGitHubPullRequestWebhook,
  verifyGitHubPullRequestWebhookSignature,
} from "../src/session/githubPullRequestWebhook.js";

const secret = "a-high-entropy-test-secret-with-more-than-32-characters";
const headers = {
  "x-github-delivery": "72d3162e-cc78-11e3-81ab-4c9367dc0958",
  "x-github-event": "pull_request",
};

function payload(overrides: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({
    action: "opened",
    repository: { full_name: "acme/widgets", html_url: "https://github.com/acme/widgets" },
    pull_request: {
      number: 42,
      title: "Add a feature",
      html_url: "https://github.com/acme/widgets/pull/42",
      user: { login: "contributor" },
      draft: false,
      base: { ref: "main" },
      head: { ref: "feature/example", sha: "0123456789abcdef0123456789abcdef01234567" },
    },
    ...overrides,
  }));
}

function signature(body: Uint8Array): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

test("GitHub signature checks the exact raw bytes and rejects malformed or absent signatures", () => {
  const body = payload();
  const valid = signature(body);
  assert.equal(verifyGitHubPullRequestWebhookSignature(secret, valid, body), true);
  assert.equal(verifyGitHubPullRequestWebhookSignature(secret, valid, Buffer.from(`${body.toString()} `)), false);
  assert.equal(verifyGitHubPullRequestWebhookSignature(secret, null, body), false);
  assert.equal(verifyGitHubPullRequestWebhookSignature("short", valid, body), false);
  assert.equal(verifyGitHubPullRequestWebhookSignature(secret, "sha1=deadbeef", body), false);
});

test("only bounded pull-request payloads with required review fields are accepted", () => {
  const parsed = parseGitHubPullRequestWebhook(headers, payload());
  assert.equal(parsed.kind, "pull-request");
  if (parsed.kind !== "pull-request") return;
  assert.deepEqual(parsed.event, {
    deliveryId: headers["x-github-delivery"],
    action: "opened",
    repository: { fullName: "acme/widgets", url: "https://github.com/acme/widgets" },
    pullRequest: {
      number: 42,
      title: "Add a feature",
      url: "https://github.com/acme/widgets/pull/42",
      author: "contributor",
      draft: false,
      baseRef: "main",
      headRef: "feature/example",
      headSha: "0123456789abcdef0123456789abcdef01234567",
    },
  });
  assert.deepEqual(
    parseGitHubPullRequestWebhook({ ...headers, "x-github-event": "issues" }, payload()),
    { kind: "ignored", deliveryId: headers["x-github-delivery"], reason: "event" },
  );
  assert.deepEqual(
    parseGitHubPullRequestWebhook(headers, payload({ action: "closed" })),
    { kind: "ignored", deliveryId: headers["x-github-delivery"], reason: "action" },
  );
  assert.equal(parseGitHubPullRequestWebhook(headers, Buffer.from("not json")).kind, "invalid");
  assert.equal(parseGitHubPullRequestWebhook({ ...headers, "x-github-delivery": "bad" }, payload()).kind, "invalid");
  assert.equal(parseGitHubPullRequestWebhook(headers, payload({ pull_request: { number: -1 } })).kind, "invalid");
});
