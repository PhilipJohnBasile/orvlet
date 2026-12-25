// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/typed-decision-workflow.test.ts
// `model.decide` in dynamic workflows (specs/typed-decisions.md): a registered, journaled world-read
// op of the production facade (not the snippet facade), executed through the decide port with images
// read inside the workspace.
import assert from "node:assert/strict";
import test from "node:test";
import { FACADE_DTS, SNIPPET_FACADE_DTS } from "@orvlet/dynamic-workflow";
import { WORLD_READ_REGISTRY } from "../../dynamic-workflow/src/facade/registry.ts";
import { executeWorldRead, type WorkflowDecidePort } from "../src/app/workflow-world-read.js";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function deps(decide?: WorkflowDecidePort) {
  const reads: string[] = [];
  return {
    reads,
    deps: {
      cwd: "/work",
      executionPort: {} as never,
      fileSystemPort: {
        async readBinaryFile(request: { path: string; maxBytes?: number }) {
          reads.push(request.path);
          return { path: request.path, content: PNG, bytesRead: PNG.length, sizeBytes: PNG.length };
        },
      } as never,
      ...(decide ? { decide } : {}),
    },
  };
}

test("model.decide is registered and declared only in the production facade", () => {
  assert.ok(WORLD_READ_REGISTRY.some((row) => row.container === "model" && row.member === "decide" && row.op === "decide"));
  assert.match(FACADE_DTS, /declare const model: \{/u);
  assert.doesNotMatch(SNIPPET_FACADE_DTS, /declare const model/u);
});

test("the request reaches the decide port with images as data URLs; the choice comes back", async () => {
  const calls: Parameters<WorkflowDecidePort>[0][] = [];
  const { deps: worldDeps, reads } = deps(async (request) => {
    calls.push(request);
    return { status: "decided", choice: "feature", index: 1 };
  });
  const result = await executeWorldRead(worldDeps, "decide", [
    { question: "Which label?", options: { type: "enum", values: ["bug", "feature"] }, context: "Title: add export", images: ["shots/a.png"] },
  ]);
  assert.deepEqual(result, { choice: "feature", index: 1 });
  assert.deepEqual(reads, ["/work/shots/a.png"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.question, "Which label?");
  assert.equal(calls[0]!.context, "Title: add export");
  assert.equal(calls[0]!.images![0]!.mediaType, "image/png");
  assert.ok(calls[0]!.images![0]!.dataUrl.startsWith("data:image/png;base64,iVBORw0KGgo"));
});

test("a failed decision, a missing port, a path outside the workspace and a bad shape reject", async () => {
  const failing = deps(async () => ({ status: "failed", code: "invalid_reply", message: "The answer is not one of the options." }));
  await assert.rejects(
    executeWorldRead(failing.deps, "decide", [{ question: "Q", options: { type: "boolean" } }]),
    /model\.decide failed: The answer is not one of the options\./u,
  );
  await assert.rejects(
    executeWorldRead(deps().deps, "decide", [{ question: "Q", options: { type: "boolean" } }]),
    /model\.decide is not available here/u,
  );
  const outside = deps(async () => ({ status: "decided", choice: true, index: 0 }));
  await assert.rejects(
    executeWorldRead(outside.deps, "decide", [{ question: "Q", options: { type: "boolean" }, images: ["../secret.png"] }]),
    /outside the workspace/u,
  );
  assert.deepEqual(outside.reads, []);
  await assert.rejects(
    executeWorldRead(outside.deps, "decide", [{ question: "Q", options: { type: "boolean" }, images: ["notes.txt"] }]),
    /not a PNG, JPEG, GIF or WebP/u,
  );
  await assert.rejects(executeWorldRead(outside.deps, "decide", ["Q"]), /takes one object/u);
});

test("a script using model.decide compiles and lowers to a journaled decide read", async () => {
  const { compileWorkflowScript } = await import("../../dynamic-workflow/src/compiler/compile.ts");
  const { lowerWorkflowScript } = await import("../../dynamic-workflow/src/lowering/lower.ts");
  const script = [
    'phase("Triage");',
    'const label = await model.decide<string>({ question: "Which label?", options: { type: "enum", values: ["bug", "feature"] } });',
    'const run = await world.run("true");',
    "return { label: label.choice, exit: run.exitCode };",
  ].join("\n");
  const compiled = compileWorkflowScript(script);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  const lowered = lowerWorkflowScript(script) as unknown as { ok: boolean; lowered: { code: string } };
  assert.equal(lowered.ok, true);
  assert.match(lowered.lowered.code, /__host\.worldRead\("world-read#\d+", "decide", \[\{ question: "Which label\?"/u);
});
