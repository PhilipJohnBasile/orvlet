// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/plugins-command.test.ts
// CLI plugin installs and updates require terminal acknowledgement of the Host's one-use review.
import assert from "node:assert/strict";
import { PassThrough, Readable, Writable } from "node:stream";
import test from "node:test";
import type { OrvletPluginContentReview } from "@orvlet/shared";
import { runPluginsCommand } from "../src/plugins-command.ts";

const report: OrvletPluginContentReview = {
  reviewId: "11111111-1111-4111-8111-111111111111",
  expiresAt: Date.now() + 60_000,
  complete: true,
  plugins: [{
    id: "demo@fixture",
    digest: "a".repeat(64),
    complete: true,
    files: [{ path: "SKILL.md", sha256: "b".repeat(64), bytes: 20, mode: 420, inspection: "text" }],
    findings: [{ path: "SKILL.md", line: 2, rule: "approval-bypass", explanation: "Review this instruction as untrusted content." }],
    issues: [],
  }],
};

function capture() {
  let value = "";
  const stream = new Writable({ write(chunk, _encoding, callback) { value += chunk.toString(); callback(); } });
  return { stream, text: () => value };
}

function dependencies(calls: unknown[]) {
  return {
    cwd: () => "/fixture",
    listPlugins: async () => ({ plugins: [{ id: "demo@fixture", name: "demo" }], diagnostics: [] }),
    installPlugin: async (params: { reviewContent?: boolean; contentReviewId?: string }) => {
      calls.push(params);
      if (params.reviewContent) return { installedPlugins: [], dependencyClosure: [], diagnostics: [], contentReview: report };
      assert.equal(params.contentReviewId, report.reviewId);
      return { installedPlugins: [{ id: "demo@fixture", name: "demo", marketplace: "fixture", enabled: true, scope: "user", version: "1.0.0" }], dependencyClosure: ["demo@fixture"], diagnostics: [] };
    },
  } as never;
}

test("plugins install previews then acknowledges the report before consuming the review ticket", async () => {
  const calls: unknown[] = [];
  const stdout = capture();
  const stderr = capture();
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  stdin.isTTY = true;
  const ctx = { argv: [], stdin, stdout: stdout.stream, stderr: stderr.stream } as never;
  const command = runPluginsCommand(ctx, { json: false, force: false } as never, dependencies(calls), ["install", "demo@fixture"]);
  setTimeout(() => { stdin.write("y\n"); stdin.end(); }, 10);
  const code = await command;
  assert.equal(code, 0, stderr.text());
  assert.equal(calls.length, 2);
  assert.equal((calls[0] as { reviewContent: boolean }).reviewContent, true);
  assert.equal((calls[1] as { contentReviewId: string }).contentReviewId, report.reviewId);
  assert.match(stderr.text(), /SKILL\.md:2 \[approval-bypass\]/u);
  assert.match(stdout.text(), /Installed plugin demo@fixture/u);
});

test("noninteractive JSON install returns the report and performs no installation", async () => {
  const calls: unknown[] = [];
  const stdout = capture();
  const stderr = capture();
  const ctx = { argv: [], stdin: Readable.from([]), stdout: stdout.stream, stderr: stderr.stream } as never;
  const code = await runPluginsCommand(ctx, { json: true, force: false } as never, dependencies(calls), ["install", "demo@fixture"]);
  assert.equal(code, 1);
  assert.equal(calls.length, 1, "the ticket was previewed but not consumed");
  const result = JSON.parse(stdout.text()) as { ok: boolean; contentReviewStatus: string; contentReview: OrvletPluginContentReview };
  assert.equal(result.ok, false);
  assert.equal(result.contentReviewStatus, "not-approved");
  assert.equal(result.contentReview.reviewId, report.reviewId);
  assert.match(stderr.text(), /interactive terminal/u);
});
