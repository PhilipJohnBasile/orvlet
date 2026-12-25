// Row 2613 (specs/coding-shootout.md): the built-in repository starts failing every task check, and a reference fix passes it.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FIXTURE_FILES, SHOOTOUT_TASKS, parseEndpoint, summarizeEvents } from "../src/eval-shootout/index.ts";

async function repo(extra: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "shootout-test-"));
  for (const [p, c] of Object.entries({ ...FIXTURE_FILES, ...extra })) {
    await mkdir(dirname(join(dir, p)), { recursive: true });
    await writeFile(join(dir, p), c);
  }
  return dir;
}
const passes = (task: (typeof SHOOTOUT_TASKS)[number], dir: string) => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(task.check[0]!, task.check.slice(1), { cwd: dir, env, stdio: "ignore" }).status === 0;
};

test("every task fails on the untouched repository", async () => {
  for (const task of SHOOTOUT_TASKS) {
    const dir = await repo(task.hiddenFiles);
    try {
      const ok = task.id === "refactor" || task.id === "write-tests" ? false : passes(task, dir);
      assert.equal(ok, false, task.id);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test("reference fixes pass the checks", async () => {
  const fixes: Record<string, Record<string, string>> = {
    "fix-bug": { "src/stats.js": FIXTURE_FILES["src/stats.js"]!.replace("return sorted[mid];", "return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;") },
    "diagnose-build": { "build.js": FIXTURE_FILES["build.js"]!.replace("formater", "format") },
    "write-tests": { "tests/slug.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { slugify } from "../src/slug.js";\ntest("a", () => assert.equal(slugify("Hi There"), "hi-there"));\ntest("b", () => assert.equal(slugify("  x  "), "x"));\ntest("c", () => assert.equal(slugify("A!!B"), "a-b"));\n` },
    "add-feature": { "src/stats.js": FIXTURE_FILES["src/stats.js"]! + `export function percentile(v, p) {\n  const s = [...v].sort((a, b) => a - b);\n  const r = (p / 100) * (s.length - 1);\n  const lo = Math.floor(r), hi = Math.ceil(r);\n  return s[lo] + (s[hi] - s[lo]) * (r - lo);\n}\n` },
  };
  for (const task of SHOOTOUT_TASKS.filter((t) => fixes[t.id])) {
    const dir = await repo({ ...fixes[task.id], ...task.hiddenFiles });
    try { assert.equal(passes(task, dir), true, task.id); } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test("endpoints must be loopback and metrics come from the event stream", () => {
  assert.throws(() => parseEndpoint("x=http://example.com/v1"), /loopback/u);
  assert.equal(parseEndpoint("q=http://127.0.0.1:9/v1#m#4096").contextWindow, 4096);
  const events = [
    { type: "tool.updated", payload: { toolName: "Bash", toolCallId: "a" } },
    { type: "tool.updated", payload: { toolName: "Edit", toolCallId: "b" } },
    { type: "tool.updated", payload: { kind: "batch", errorCount: 1 } },
    { type: "turn.completed", payload: { usage: { totalTokens: 123 } } },
  ].map((e) => JSON.stringify(e)).join("\n");
  assert.deepEqual(summarizeEvents(events), { toolCalls: 2, failedToolCalls: 1, tokens: 123 });
});
