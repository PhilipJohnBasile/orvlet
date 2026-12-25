// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/content-policy-workflow.test.ts
// `model.classify` in dynamic workflows (specs/content-policy-classification.md): a registered,
// journaled world-read op of the production facade. The policy file is read inside the workspace and
// validated before the classify port is asked; a conversation is bounded.
import assert from "node:assert/strict";
import test from "node:test";
import { FACADE_DTS, SNIPPET_FACADE_DTS } from "@orvlet/dynamic-workflow";
import { WORLD_READ_REGISTRY } from "../../dynamic-workflow/src/facade/registry.ts";
import { executeWorldRead, type WorkflowClassifyPort } from "../src/app/workflow-world-read.js";

const POLICY = JSON.stringify({
  schema: "orvlet.content-policy/1",
  id: "forum",
  version: "1",
  title: "Forum",
  instructions: "Label posts.",
  labels: [
    { id: "allowed", description: "Fine." },
    { id: "spam", description: "Advertising." },
  ],
});

function deps(classify?: WorkflowClassifyPort, files: Record<string, string> = { "/work/policy.json": POLICY }) {
  return {
    cwd: "/work",
    executionPort: {} as never,
    fileSystemPort: {
      async readTextFile(request: { path: string }) {
        const content = files[request.path];
        if (content === undefined) throw new Error("ENOENT");
        return { path: request.path, content };
      },
    } as never,
    ...(classify ? { classify } : {}),
  };
}

test("model.classify is registered and declared only in the production facade", () => {
  assert.ok(WORLD_READ_REGISTRY.some((row) => row.container === "model" && row.member === "classify" && row.op === "classify"));
  assert.match(FACADE_DTS, /classify\(request:/u);
  assert.doesNotMatch(SNIPPET_FACADE_DTS, /classify\(request:/u);
});

test("the policy is read in the workspace and the content reaches the port", async () => {
  const seen: unknown[] = [];
  const port: WorkflowClassifyPort = async (policy, content) => {
    seen.push([policy.id, content]);
    return { schema: "orvlet.policy-decision/1", policy: { id: policy.id, version: policy.version, digest: `sha256:${"0".repeat(64)}` }, outcome: "labelled", label: "spam", confidence: "high", model: { providerId: "p", modelId: "m" }, content: { kind: content.kind, sha256: "0".repeat(64), characters: 1 }, decidedAt: "2026-10-18T00:00:00.000Z" };
  };
  const record = (await executeWorldRead(deps(port), "classify", [{ policy: "policy.json", text: "Buy now" }])) as { label: string };
  assert.equal(record.label, "spam");
  await executeWorldRead(deps(port), "classify", [{ policy: "policy.json", conversation: [{ role: "user", text: "Hi" }] }]);
  assert.deepEqual(seen, [
    ["forum", { kind: "text", text: "Buy now" }],
    ["forum", { kind: "conversation", turns: [{ role: "user", text: "Hi" }] }],
  ]);
});

test("refusals: no port, outside the workspace, invalid policy, both or neither content, oversized conversation", async () => {
  const port: WorkflowClassifyPort = async () => assert.fail("the port must not be asked");
  await assert.rejects(executeWorldRead(deps(), "classify", [{ policy: "policy.json", text: "x" }]), /model\.classify is not available here/u);
  await assert.rejects(executeWorldRead(deps(port), "classify", [{ policy: "../secret.json", text: "x" }]), /model\.classify/u);
  await assert.rejects(
    executeWorldRead(deps(port, { "/work/policy.json": "{}" }), "classify", [{ policy: "policy.json", text: "x" }]),
    /schema must be/u,
  );
  await assert.rejects(executeWorldRead(deps(port), "classify", [{ policy: "policy.json" }]), /exactly one of text, conversation or images/u);
  await assert.rejects(
    executeWorldRead(deps(port), "classify", [{ policy: "policy.json", text: "x", conversation: [] }]),
    /exactly one of text, conversation or images/u,
  );
  await assert.rejects(
    executeWorldRead(deps(port), "classify", [{ policy: "policy.json", conversation: Array.from({ length: 65 }, () => ({ role: "user", text: "x" })) }]),
    /at most 64 turns/u,
  );
});
