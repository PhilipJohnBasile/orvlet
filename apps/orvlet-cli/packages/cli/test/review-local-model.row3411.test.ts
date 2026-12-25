// SPDX-License-Identifier: Apache-2.0
// Source tests for specs/headless-cli.md. Git is scripted and only test loopback listeners run.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { isLightCommandInvocation, isLocalReviewInvocation, isOfflineDiffReviewInvocation } from "../src/mcp-serve/invocation.ts";
import { runLocalReviewCommand } from "../src/review/local-review-command.ts";
import { localReviewTarget, requestLocalReview } from "../src/review/local-review-model.ts";
import { isOrvletReviewHook, renderReviewHook } from "../src/review/review-hook.ts";
import { parseReviewFailOn, reviewReachesFailOn } from "../src/review/review-format.ts";
import { stagedReviewGit, type RunGit } from "../src/review/git-diff.ts";

const MODEL = "fixture/model:4bit";
const TARGET = "http://127.0.0.1:1234/v1";
const FILE = "app.ts";
const PATCH = "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-export const a = 1;\n+export const a = '1';\n";
const FINDING = {
  path: FILE, startLine: 1, endLine: 1, severity: "high" as const, priority: "P1" as const,
  title: "Type changed", body: "The export is now a string.",
};

function answer(findings: unknown[], extra = {}) {
  return JSON.stringify({ choices: [{
    finish_reason: "stop",
    message: { role: "assistant", content: JSON.stringify({ findings }), ...extra },
  }] });
}

async function responder(t: TestContext, respond: (response: ServerResponse, n: number) => void) {
  const requests: Array<{ path?: string; headers: Record<string, unknown>; body: string }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
    respond(res, requests.length);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}/v1`, requests };
}

async function run(url: string, args: string[], patches = [PATCH]) {
  const commands: string[][] = [];
  let index = 0;
  const runGit: RunGit = async (argv) => {
    commands.push([...argv]);
    const stdout = argv[0] === "diff" ? patches[Math.min(index++, patches.length - 1)]!
      : argv[1] === "--is-inside-work-tree" ? "true\n" : "/project\n";
    return { code: 0, stdout };
  };
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const code = await runLocalReviewCommand({
    argv: ["review", "--local-model", MODEL, "--base-url", url, ...args],
    cwd: "/project", stdin: new PassThrough(), stdout, stderr, runGit,
  });
  return { code, commands, out: String(stdout.read() ?? ""), err: String(stderr.read() ?? "") };
}

test("local mode is distinct from offline rules and existing agent review", () => {
  for (const argv of [
    ["review", "--staged", "--local-model", MODEL, "--base-url", TARGET],
    ["--cwd", "/project", "review", "--branch=main", `--local-model=${MODEL}`],
    ["review", "hook", "show"], ["review", "hook", "install", "--yes"],
  ]) {
    assert.equal(isLightCommandInvocation(argv), true);
    assert.equal(isLocalReviewInvocation(argv), true);
    assert.equal(isOfflineDiffReviewInvocation(argv), false);
  }
  for (const argv of [["review", "--staged"], ["review", "--branch", "main"], ["review", "--offline"]]) {
    assert.ok(isOfflineDiffReviewInvocation(argv));
    assert.ok(!isLocalReviewInvocation(argv));
  }
  assert.equal(isLightCommandInvocation(["review", "--staged", "--model", "provider/model"]), false);
  assert.equal(isLightCommandInvocation(["review", "--base", "main"]), false);
  assert.equal(parseReviewFailOn("p2"), "P2");
  assert.throws(() => parseReviewFailOn("P9"));
  assert.equal(reviewReachesFailOn([FINDING], "P0"), false);
  assert.equal(reviewReachesFailOn([FINDING], "P3"), true);
  assert.equal(reviewReachesFailOn([FINDING], undefined), false);
});

test("endpoint and model validation excludes URLs, credentials, DNS and shell input", () => {
  for (const url of [
    "https://example.invalid/v1", "http://10.0.0.1:1234/v1", "http://127.0.0.1.example.invalid:1234/v1",
    "http://localhost:1234/v1", "http://127.1:1234/v1", "http://127.0.0.1:65536/v1",
    "http://x:y@127.0.0.1:1234/v1", TARGET + "?key=test", TARGET + "#fragment", TARGET + "/../v1",
  ]) assert.throws(() => localReviewTarget(MODEL, url));
  for (const model of ["", "x\nexit", "foo; false", "--foo", "x'$(id)", "sk-" + "a".repeat(32)]) {
    assert.throws(() => localReviewTarget(model, TARGET));
  }
  assert.equal(localReviewTarget(MODEL, "http://[::1]:1234/v1/").baseUrl, "http://[::1]:1234/v1");
});

test("hook scripts quote absolute paths, pin the CLI and default to offline or P1", () => {
  const opts = { executable: "/opt/node", script: "/opt/it's here/cli.cjs" };
  const offline = renderReviewHook(opts);
  assert.match(offline, /review --staged --offline/u);
  assert.ok(offline.includes("it'\\''s here"));
  assert.doesNotMatch(offline, /command -v|exec orvlet|--local-model/u);
  const local = renderReviewHook({ ...opts, electron: true, target: localReviewTarget(MODEL, TARGET) });
  assert.ok(isOrvletReviewHook(local));
  assert.ok(!isOrvletReviewHook(local + "exit 0\n"));
  assert.match(local, /export ELECTRON_RUN_AS_NODE=1/u);
  assert.match(local, /--local-model 'fixture\/model:4bit' --base-url 'http:\/\/127\.0\.0\.1:1234\/v1' --fail-on P1/u);
  assert.throws(() => renderReviewHook({ ...opts, script: "relative.js" }));
  assert.throws(() => renderReviewHook({ ...opts, executable: "/bad\narg" }));
});

test("staged and branch reviews use one tool-free request, recheck the diff and rank output", async (t) => {
  const { requests, url } = await responder(t, (res) => res.end(answer([FINDING])));
  const first = await run(url, ["--staged", "--fail-on", "P1"]);
  assert.equal(first.code, 2, first.err);
  assert.match(first.out, /\[P1\] app\.ts:1 Type changed/u);
  assert.match(first.out, /token usage unavailable/u);
  assert.equal(first.commands.filter(([cmd]) => cmd === "diff").length, 2);
  for (const command of first.commands.filter(([cmd]) => cmd === "diff")) {
    assert.ok(command.includes("--cached") && command.includes("--no-ext-diff") && command.includes("--no-textconv"));
  }
  assert.ok(!first.commands.some(([cmd]) => cmd === "ls-files"));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.path, "/v1/chat/completions");
  assert.equal(requests[0]?.headers.authorization, undefined);
  const posted = JSON.parse(requests[0]!.body);
  assert.equal(posted.tools, undefined);
  assert.equal(posted.model, MODEL);
  assert.match(posted.messages[0].content, /untrusted data/u);
  assert.deepEqual(JSON.parse(posted.messages[1].content), [{ path: FILE, patch: PATCH.trimEnd() }]);
  assert.ok(!requests[0]!.body.includes("/project"));
  const second = await run(url, ["--branch", "main", "--fail-on", "P0", "--json"]);
  assert.equal(second.code, 0, second.err);
  assert.ok(second.commands.some((args) => args.includes("main...HEAD") && !args.includes("--cached")));
  assert.equal(JSON.parse(second.out).findings[0].priority, "P1");
  assert.equal(requests.length, 2);
  const stale = await run(url, ["--staged"], [PATCH, ""]);
  assert.equal(stale.code, 1);
  assert.match(stale.err, /diff changed/u);
  assert.equal(stale.out, "");
});

test("invalid arguments, sensitive, ambiguous, empty or incomplete diffs never reach the model", async (t) => {
  const { requests, url } = await responder(t, (res) => res.end(answer([])));
  for (const args of [
    [], ["--staged", "--fail-on", "P7"], ["--staged", "--offline"], ["--staged", "--model", "x"],
    ["--staged", "--branch", "main"], ["--branch=--output=x"], ["--branch", "main..head"], ["--branch", "ghp_" + "x".repeat(24)],
    ["--staged", "--base-url", TARGET], ["--staged", "--local-model", "x"],
  ]) assert.equal((await run(url, args)).code, 1);
  assert.equal((await run(url, ["--staged"], [""])).code, 0);
  const secret = "ghp_" + "K".repeat(35);
  for (const patch of [
    PATCH.replace("1;", secret), PATCH + "+API_KEY=DemoPrivate123\n", PATCH + " " + secret + "\n",
    PATCH + "+-----BEGIN RSA PRIVATE KEY-----\n", PATCH.replaceAll(FILE, ".env"),
    PATCH.replace("a/app.ts\n+++", "a/.npmrc\n+++"), PATCH.replaceAll(FILE, ".ssh/id_rsa"),
    PATCH.replaceAll(FILE, secret), PATCH + "+" + "a".repeat(40_001), PATCH.repeat(41),
    PATCH + "diff --git a/b b/b\nBinary files a/b and b/b differ\n", "truncated",
  ]) {
    const result = await run(url, ["--staged", "--json"], [patch]);
    assert.equal(result.code, 1);
    assert.equal(result.out, "");
    assert.ok(!result.err.includes(secret) && !result.err.includes("DemoPrivate"));
  }
  assert.equal(requests.length, 0);
  await assert.rejects(stagedReviewGit("/project", async () => ({ code: 0, stdout: "/project/.git\n" }), "/other/index"));
});

test("redirects, truncated or oversized replies, tool calls and invalid findings fail closed", async (t) => {
  const other = await responder(t, (res) => res.end(answer([])));
  const outputs = [
    "private reply", JSON.stringify({ choices: [{ finish_reason: "length", message: { role: "assistant", content: '{"findings":[]}' } }] }),
    answer([], { tool_calls: [{ id: "call" }] }), answer([{ ...FINDING, path: "other.ts" }]),
    answer([{ ...FINDING, title: "hidden\u001b[31m" }]), answer([{ priority: "P0" }]),
    answer([{ ...FINDING, priority: "P9" }]), answer([{ ...FINDING, startLine: 3, endLine: 2 }]),
    answer([{ ...FINDING, body: "sk-" + "a".repeat(32) }]), "x".repeat(1024 * 1024 + 1),
  ];
  const { requests, url } = await responder(t, (res, n) => {
    if (n === 1) res.writeHead(307, { location: other.url }).end();
    else res.end(outputs[n - 2]);
  });
  for (let i = 0; i <= outputs.length; i++) {
    const result = await run(url, ["--staged"]);
    assert.equal(result.code, 1, `response ${i}`);
    assert.equal(result.out, "");
    assert.ok(!result.err.includes("private reply"));
  }
  assert.equal(other.requests.length, 0);
  assert.equal(requests.length, outputs.length + 1);
  await assert.rejects(requestLocalReview(localReviewTarget(MODEL, url), [{ path: FILE, patch: PATCH }], AbortSignal.abort()));
});
