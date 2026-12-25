import assert from "node:assert/strict";
import test from "node:test";
import { createGitHubService, type GitHubServiceOptions } from "../src/git/githubService.js";
import type { GitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

function fixtureGit(): GitCommandProvider {
  return {
    resolveGitBinary: async () => "/usr/bin/git",
    run: async ({ args }) => {
      let stdout = "";
      if (args[0] === "rev-parse") stdout = "/tmp/orvlet-row1202-repository";
      else if (args[0] === "symbolic-ref") stdout = "main";
      else if (args[0] === "config" && args.at(-1) === "branch.main.remote") stdout = "origin";
      else if (args[0] === "config" && args.at(-1) === "branch.main.merge") stdout = "refs/heads/main";
      else if (args[0] === "rev-list") stdout = "0";
      else if (args[0] === "remote") stdout = "https://github.com/acme/project.git";
      return { exitCode: 0, stdout, stderr: "", timedOut: false, outputTruncated: false } as never;
    },
  } as GitCommandProvider;
}

function serviceWithDiff(
  diff: string,
  headers: HeadersInit[] = [],
  status = 200,
  responseHeaders: HeadersInit = {},
): {
  service: ReturnType<typeof createGitHubService>;
  headers: HeadersInit[];
  responseBodyReads: () => number;
  responseBodyCancels: () => number;
} {
  let bodyReads = 0;
  let bodyCancels = 0;
  const options: GitHubServiceOptions = {
    gitCommandProvider: fixtureGit(),
    ghCommand: "/__orvlet_row1202_missing_gh__",
    credentialStore: { load: async () => "fixture-token", save: async () => {}, delete: async () => {} },
    fetch: async (input, init) => {
      headers.push(init?.headers ?? {});
      assert.equal(String(input), "https://api.github.com/repos/acme/project/pulls/7");
      const bytes = new TextEncoder().encode(diff);
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          bodyReads += 1;
          controller.enqueue(bytes);
          controller.close();
        },
        cancel() {
          bodyCancels += 1;
        },
      }, { highWaterMark: 0 });
      return new Response(body, { status, headers: responseHeaders });
    },
  };
  return {
    service: createGitHubService(options),
    headers,
    responseBodyReads: () => bodyReads,
    responseBodyCancels: () => bodyCancels,
  };
}

test("GitHub PR diff uses the existing saved-token REST transport and documented diff media type", async () => {
  const { service, headers } = serviceWithDiff("diff --git a/a.ts b/a.ts\n+export const value = 1;\n");
  const result = await service.getPullRequestDiff({ workspacePath: "/tmp/orvlet-row1202-repository", number: 7 });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.truncated, false);
  assert.match(result.value.text, /export const value/u);
  const requestHeaders = new Headers(headers[0]);
  assert.equal(requestHeaders.get("accept"), "application/vnd.github.v3.diff");
  assert.equal(requestHeaders.get("authorization"), "Bearer fixture-token");
});

test("GitHub PR diff response is cut at the byte cap", async () => {
  const cap = 2 * 1024 * 1024;
  const { service } = serviceWithDiff("x".repeat(cap + 1));
  const result = await service.getPullRequestDiff({ workspacePath: "/tmp/orvlet-row1202-repository", number: 7 });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.truncated, true);
  assert.equal(Buffer.byteLength(result.value.text), cap);
});

test("GitHub PR diff does not return a raw provider error body", async () => {
  const privateErrorBody = "private source marker; sk-proj-abcdefghijklmnop";
  const { service, responseBodyReads, responseBodyCancels } = serviceWithDiff(privateErrorBody, [], 500);
  const result = await service.getPullRequestDiff({ workspacePath: "/tmp/orvlet-row1202-repository", number: 7 });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.message, "The watched pull-request diff could not be read.");
  assert.doesNotMatch(result.error.message, /private source marker|sk-proj-abcdefghijklmnop/u);
  assert.equal(responseBodyReads(), 0);
  assert.equal(responseBodyCancels(), 1);
});

test("GitHub PR diff classifies a 403 Retry-After as rate-limited without reading the body", async () => {
  const privateErrorBody = "secondary limit details; sk-proj-abcdefghijklmnop";
  const { service, responseBodyReads, responseBodyCancels } = serviceWithDiff(privateErrorBody, [], 403, { "Retry-After": "60" });
  const result = await service.getPullRequestDiff({ workspacePath: "/tmp/orvlet-row1202-repository", number: 7 });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.code, "rate-limited");
  assert.equal(result.error.message, "GitHub rate limit reached. Try again later.");
  assert.ok(Number.isFinite(Date.parse(result.error.resetAt ?? "")));
  assert.doesNotMatch(JSON.stringify(result.error), /secondary limit details|sk-proj-abcdefghijklmnop/u);
  assert.equal(responseBodyReads(), 0);
  assert.equal(responseBodyCancels(), 1);
});
