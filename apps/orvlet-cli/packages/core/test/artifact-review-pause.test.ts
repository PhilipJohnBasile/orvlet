// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/artifact-review-pause.test.ts
// Artifact review policy (specs/review-feedback.md, section 2): the runtime pauses after an
// artifact write and waits for the user; Continue, Request changes and Don't continue reach the
// model; `never`, small changes and other files do not ask; Full access still pauses.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  CollaborationMode,
  PermissionBrokerRequest,
  PermissionBrokerResult,
  PermissionRuleset,
  SessionId,
} from "@orvlet/contracts";
import { artifactReviewRequired, parseArtifactReviewPolicy } from "@orvlet/shared";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { countArtifactChangedLines } from "../src/tool/executor/artifact-review-pause.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

function executor(
  root: string,
  rules: PermissionRuleset,
  answer: (request: PermissionBrokerRequest) => Promise<PermissionBrokerResult>,
  mode: CollaborationMode = "yolo",
) {
  const registry = createToolRegistry();
  registry.register(writeToolEntry);
  registry.register(editToolEntry);
  const requests: PermissionBrokerRequest[] = [];
  const instance = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return answer(request);
      },
    },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => rules,
      saveProjectPermission: async () => rules,
    } as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    workingDirectory: root,
    workspaceRoot: root,
    mode,
  });
  return {
    requests,
    run: (name: string, input: unknown) => instance.execute({ id: `call_${requests.length}_${name}`, name, input }),
  };
}

async function withRoot(body: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-artifact-review-")));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const ALWAYS: PermissionRuleset = { version: 1, artifactReview: { mode: "always" } };

function text(result: unknown): string {
  return JSON.stringify(result);
}

test("policy parsing and the changed-lines rule", () => {
  assert.deepEqual(parseArtifactReviewPolicy(undefined), { mode: "never" });
  assert.deepEqual(parseArtifactReviewPolicy({ mode: "overLines" }), { mode: "never" }, "invalid reads as never");
  assert.deepEqual(parseArtifactReviewPolicy({ mode: "overLines", minChangedLines: 10 }), { mode: "overLines", minChangedLines: 10 });
  assert.equal(artifactReviewRequired({ mode: "overLines", minChangedLines: 10 }, 10), false);
  assert.equal(artifactReviewRequired({ mode: "overLines", minChangedLines: 10 }, 11), true);
  assert.equal(artifactReviewRequired({ mode: "always" }, 0), true);
  assert.equal(artifactReviewRequired({ mode: "never" }, 1_000), false);
  assert.equal(countArtifactChangedLines({ type: "create", content: "a\nb\nc\n", structuredPatch: [] }), 3);
  assert.equal(
    countArtifactChangedLines({ structuredPatch: [{ lines: [" keep", "-old", "+new", "+more"] }] }),
    3,
  );
});

test("Full access still pauses: the write waits until the user continues", async () => {
  await withRoot(async (root) => {
    let release: (result: PermissionBrokerResult) => void = () => undefined;
    const run = executor(root, ALWAYS, () => new Promise((resolve) => (release = resolve)));
    let settled = false;
    const pending = run.run("Write", { file_path: join(root, "report.md"), content: "# Report\n\nBody\n" }).then((result) => {
      settled = true;
      return result;
    });
    for (let index = 0; index < 50 && run.requests.length === 0; index += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(run.requests.length, 1, "the review was asked");
    const request = run.requests[0]!;
    assert.equal(request.toolName, "ArtifactReview");
    assert.equal(request.optionsPolicy, "artifact-review");
    assert.deepEqual(request.input, { file_path: join(root, "report.md"), changedLines: 3 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(settled, false, "the tool result waits for the answer");
    release({ decision: "allow", reason: "Reviewed" });
    const result = await pending;
    assert.equal(result.success, true);
    assert.match(text(result.modelContent), /The user reviewed report\.md and approved it\./);
    assert.equal(result.turnControl, undefined);
  });
});

test("Request changes reaches the model and the turn continues", async () => {
  await withRoot(async (root) => {
    const run = executor(root, ALWAYS, async () => ({
      decision: "deny",
      reason: "Use a table for the numbers",
      artifactReviewFeedback: "Use a table for the numbers",
    }));
    const result = await run.run("Write", { file_path: join(root, "page.html"), content: "<p>1</p>\n" });
    assert.equal(result.success, true, "the file was written");
    assert.match(text(result.modelContent), /asked for changes: Use a table for the numbers/);
    assert.equal(result.turnControl, undefined);
  });
});

test("Don't continue stops the turn after this result", async () => {
  await withRoot(async (root) => {
    const run = executor(root, ALWAYS, async () => ({ decision: "deny", reason: "Not approved" }));
    const result = await run.run("Write", { file_path: join(root, "diagram.mmd"), content: "graph TD\nA-->B\n" });
    assert.equal(result.success, true);
    assert.match(text(result.modelContent), /did not approve diagram\.mmd\. Stop and wait/);
    assert.deepEqual(result.turnControl, { reason: "artifact_review_declined", stopTurnAfterResult: true });
  });
});

test("never, small changes and non-artifact files do not ask", async () => {
  await withRoot(async (root) => {
    const never = executor(root, { version: 1 }, async () => ({ decision: "allow" }));
    await never.run("Write", { file_path: join(root, "a.md"), content: "x\n" });
    assert.equal(never.requests.length, 0);
    const over = executor(root, { version: 1, artifactReview: { mode: "overLines", minChangedLines: 5 } }, async () => ({ decision: "allow" }));
    await over.run("Write", { file_path: join(root, "b.md"), content: "1\n2\n" });
    assert.equal(over.requests.length, 0, "2 lines is not over 5");
    await over.run("Write", { file_path: join(root, "c.md"), content: "1\n2\n3\n4\n5\n6\n" });
    assert.equal(over.requests.length, 1, "6 lines is over 5");
    const code = executor(root, ALWAYS, async () => ({ decision: "allow" }));
    await code.run("Write", { file_path: join(root, "main.ts"), content: "export {};\n" });
    assert.equal(code.requests.length, 0, "code files are not artifacts");
  });
});
