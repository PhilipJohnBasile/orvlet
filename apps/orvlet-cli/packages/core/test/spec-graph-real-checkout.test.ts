// Run with: pnpm exec tsx --tsconfig apps/orvlet-cli/packages/core/tsconfig.json --test apps/orvlet-cli/packages/core/test/spec-graph-real-checkout.test.ts
// SpecValidate over the Orvlet checkout this test lives in (specs/spec-graph.md, "Executed"):
// every specs/**/*.md file is indexed, with implicit nodes for files without spec frontmatter.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { specGetToolEntry, specGrepToolEntry, specValidateToolEntry } from "../src/tool/handlers/spec-graph.ts";
import { specIndexFor } from "../src/tool/handlers/spec-graph-support.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..", "..", "..");

async function listSpecs(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...await listSpecs(path));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(path);
  }
  return files;
}

test("SpecValidate over the real Orvlet checkout indexes every specs/**/*.md file", async () => {
  const context = {
    toolCallId: "call_real",
    traceId: "trace_real",
    abortSignal: new AbortController().signal,
    workingDirectory: ROOT,
    workspaceRoot: ROOT,
    sessionId: "sess",
    fileSystemPort: new NodeFileSystemAdapter(),
  } as unknown as ToolExecutionContext;
  const specFiles = await listSpecs("specs");
  const started = performance.now();
  const validate = (await specValidateToolEntry.handler({}, context)) as Record<string, any>;
  const coldMs = Math.round(performance.now() - started);
  const warmStarted = performance.now();
  const index = specIndexFor(context);
  assert.ok(!("error" in index));
  const graph = await index.graph();
  const graphWarmMs = Math.round(performance.now() - warmStarted);
  const grepStarted = performance.now();
  const grep = (await specGrepToolEntry.handler({ pattern: "workspaceIdentity", limit: 20 }, context)) as Record<string, any>;
  const grepMs = Math.round(performance.now() - grepStarted);
  console.log(
    JSON.stringify({
      specFilesUnderSpecs: specFiles.length,
      nodes: validate.nodes,
      implicitNodes: validate.implicitNodes,
      counts: validate.counts,
      valid: validate.valid,
      validateColdMs: coldMs,
      graphWarmMs,
      grepMatches: grep.matches.length,
      grepMs,
    }),
  );
  assert.equal(validate.status, "success");
  assert.ok(validate.nodes >= 902, `expected at least 902 nodes, got ${validate.nodes}`);
  const indexedPaths = new Set([...graph.nodes.values()].map((node) => node.path));
  assert.deepEqual(specFiles.filter((path) => !indexedPaths.has(path)), [], "all workspace specs are indexed");
  const sample = (await specGetToolEntry.handler({ id: "standalone-desktop" }, context)) as Record<string, any>;
  assert.equal(sample.node.implicit, true);
  assert.equal(sample.node.path, "specs/standalone-desktop.md");
});
