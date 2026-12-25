// Run with: pnpm exec tsx --test tests/research-triangulation-mutations-row1140.test.ts
// Row 1140 gate 1, mutation sub-clause: tests/research-triangulation-workflow.test.ts must FAIL
// under each recorded mutation of the shipped deep-research template —
//   1. recovery removed (a researcher that ended without submit_result is not asked again),
//   2. cross-check provenance check removed (a cross-check page need not be fetched / new-site),
//   3. reference-marker removal removed ([n]/[citation needed] markers stay in normalized text),
//   4. checker-receipt quotes removed (a checker quote counts only if a researcher reported it).
// Each mutation is applied to a copy of the shipped SKILL.md and the workflow suite is re-run
// against it (ORVLET_DEEP_RESEARCH_SKILL); a mutation that leaves the suite green fails here.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const SKILL_PATH = join(import.meta.dirname, "../apps/orvlet-cli/packages/orvlet-guide-plugin/skills/deep-research/SKILL.md");
const SUITE = join(import.meta.dirname, "research-triangulation-workflow.test.ts");

interface Mutation {
  name: string;
  apply(source: string): string;
}

const replaceOnce = (name: string, find: string, replace: string) => (source: string) => {
  assert.ok(source.includes(find), `mutation ${name}: anchor not found in the shipped template`);
  return source.replace(find, replace);
};

const MUTATIONS: Mutation[] = [
  {
    name: "recovery removed",
    apply: replaceOnce(
      "recovery removed",
      "return await researcher.ask<Findings>(SUBMIT_NOW);",
      "return { claims: [], unreadable: [] };",
    ),
  },
  {
    name: "cross-check provenance check removed",
    apply: replaceOnce(
      "cross-check provenance check removed",
      "if (site === null || claim.supportSites.includes(site) || !isOnFetchedPage(found)) return;",
      "if (site === null) return;",
    ),
  },
  {
    name: "reference-marker removal removed",
    apply: replaceOnce(
      "reference-marker removal removed",
      "    .replace(/\\[(?:\\d+|[a-z]|citation needed)\\]/giu, \"\")\n",
      "",
    ),
  },
  {
    name: "checker-receipt quotes removed",
    apply: replaceOnce(
      "checker-receipt quotes removed",
      "      ((readUrls.has(source.url) && readQuotesByUrl.get(source.url)?.has(source.quote.trim()) === true) ||\n        (isShortQuote(source.quote) && isOnFetchedPage(source))) &&",
      "      (readUrls.has(source.url) && readQuotesByUrl.get(source.url)?.has(source.quote.trim()) === true) &&",
    ),
  },
];

function runSuite(skillPath: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    // The child must not inherit this process's test-runner context, or node:test refuses
    // to run the nested suite ("run() is being called recursively").
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("NODE_TEST")),
    );
    const child = spawn("pnpm", ["exec", "tsx", "--test", SUITE], {
      cwd: join(import.meta.dirname, ".."),
      env: { ...env, ORVLET_DEEP_RESEARCH_SKILL: skillPath },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

for (const mutation of MUTATIONS) {
  test(`the workflow suite fails with ${mutation.name}`, { timeout: 600_000 }, async (t) => {
    const original = await readFile(SKILL_PATH, "utf8");
    const mutated = mutation.apply(original);
    assert.notEqual(mutated, original, `mutation "${mutation.name}" changed nothing`);
    const dir = await mkdtemp(join(tmpdir(), "orvlet-row1140-mutation-"));
    t.after(async () => rm(dir, { recursive: true, force: true }));
    const mutatedPath = join(dir, "SKILL.md");
    await writeFile(mutatedPath, mutated);
    const { code, output } = await runSuite(mutatedPath);
    assert.notEqual(
      code,
      0,
      `the workflow suite PASSED with ${mutation.name}; the mutation is not covered.\n${output.slice(-3_000)}`,
    );
    assert.match(output, /fail [1-9]/u, `expected failing tests under ${mutation.name}:\n${output.slice(-3_000)}`);
  });
}
