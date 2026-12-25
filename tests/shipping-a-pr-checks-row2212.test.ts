// Run with: pnpm exec tsx --test tests/shipping-a-pr-checks-row2212.test.ts
// specs/shipping-a-pr-skill.md (row 2212): snapshot by default, bounded wait on request, every merge state.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { SKILL_DIR, makeFakeGh } from "./shipping-a-pr-fixtures.ts";

const exec = promisify(execFile);
const SCRIPT = join(SKILL_DIR, "scripts", "pr-status.mjs");
const view = (mergeStateStatus: string, extra: Record<string, unknown> = {}) => ({ number: 7, url: "https://example.test/pr/7", state: "OPEN", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus, headRefOid: "abc", reviewDecision: "", ...extra });
const check = (name: string, bucket: string) => ({ name, bucket, state: bucket.toUpperCase(), link: `https://example.test/run/${name}` });

async function runStatus(gh: ReturnType<typeof makeFakeGh>, ...args: string[]) {
  try {
    const { stdout } = await exec("node", [SCRIPT, ...args], { env: gh.env });
    return { code: 0, out: JSON.parse(stdout) };
  } catch (error) {
    const failure = error as { code: number; stdout: string };
    return { code: failure.code, out: JSON.parse(failure.stdout) };
  }
}

test("row 2212: default is one snapshot with no polling", async () => {
  const gh = makeFakeGh({ views: [view("BLOCKED")], checks: [[check("build", "pass"), check("e2e", "pending"), check("lint", "fail")]] });
  const { code, out } = await runStatus(gh);
  assert.equal(code, 0);
  assert.equal(out.mode, "snapshot");
  assert.equal(out.polls, 1);
  assert.deepEqual(out.checks, { pass: 1, fail: 1, pending: 1, skipping: 0, cancel: 0 });
  assert.deepEqual(out.failing.map((c: { name: string }) => c.name), ["lint"]);
  assert.deepEqual(out.pending, ["e2e"]);
  assert.equal(out.ready, false);
  assert.equal(out.settled, false);
  assert.deepEqual(gh.calls().map((c) => c.slice(0, 2).join(" ")), ["pr view", "pr checks"]);
});

test("row 2212: --wait polls until checks settle and the state is known", async () => {
  const gh = makeFakeGh({
    views: [view("UNKNOWN"), view("BLOCKED"), view("CLEAN")],
    checks: [[check("build", "pending")], [check("build", "pending")], [check("build", "pass")]],
  });
  const { code, out } = await runStatus(gh, "--wait", "--interval-ms", "1");
  assert.equal(code, 0);
  assert.equal(out.mode, "wait");
  assert.equal(out.polls, 3);
  assert.equal(out.timedOut, false);
  assert.equal(out.mergeState, "CLEAN");
  assert.equal(out.ready, true);
});

test("row 2212: --wait that never settles times out as unsettled, never ready", async () => {
  const gh = makeFakeGh({ views: [view("CLEAN")], checks: [[check("build", "pending")]] });
  const { code, out } = await runStatus(gh, "--wait", "--interval-ms", "5", "--timeout-ms", "60");
  assert.equal(code, 2);
  assert.equal(out.timedOut, true);
  assert.equal(out.ready, false);
  assert.ok(out.polls >= 2);
});

test("row 2212: every merge state has an action and only the mergeable ones are ready", async () => {
  const expected: Record<string, boolean> = { CLEAN: true, UNSTABLE: true, HAS_HOOKS: true, BEHIND: false, DIRTY: false, BLOCKED: false, UNKNOWN: false, DRAFT: false, WEIRD_NEW_VALUE: false };
  for (const [state, ready] of Object.entries(expected)) {
    const gh = makeFakeGh({ views: [view(state, state === "DRAFT" ? { isDraft: true, mergeStateStatus: "CLEAN" } : {})], checks: [[check("build", "pass")]] });
    const { out } = await runStatus(gh);
    assert.equal(out.mergeState, state, state);
    assert.equal(out.ready, ready, state);
    assert.ok(out.action.length > 10, state);
  }
  const doc = readFileSync(join(SKILL_DIR, "checks.md"), "utf8");
  for (const state of ["CLEAN", "UNSTABLE", "HAS_HOOKS", "BEHIND", "DIRTY", "BLOCKED", "DRAFT", "UNKNOWN"]) assert.ok(doc.includes(`| ${state} |`), state);
});

test("row 2212: the skill points to the snapshot default and wait-on-request", () => {
  const skill = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
  assert.match(skill, /checks\.md/u);
  const doc = readFileSync(join(SKILL_DIR, "checks.md"), "utf8");
  assert.match(doc, /Snapshot \(default\)/u);
  assert.match(doc, /Wait \(only on request\)/u);
});
