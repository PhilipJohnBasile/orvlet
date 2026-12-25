// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/present-deliverables-agent.test.ts
// specs/present-deliverables.md: the real agent offers `present` in a desktop session (Full profile),
// a scripted model calls it, and the Host's task outputs store derives the task's outputs from the
// session's persisted messages, searches them across tasks and saves the files to a chosen folder.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startProtocolAgent } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { createTaskOutputStore } from "../packages/services/src/task-outputs/taskOutputStore.ts";
import type { MessageLike } from "../packages/services/src/task-outputs/deriveTaskOutputs.ts";

test("a present call in a real session becomes the task's outputs", { timeout: 90_000 }, async () => {
  let workspace = "";
  let presented = false;
  const harness = await startProtocolAgent(
    (body) => {
      const toolDefs = body.tools as Array<{ function?: { name?: string; description?: string } }>;
      const tools = toolDefs.map((tool) => tool.function?.name);
      if (!presented) {
        if (!tools.includes("present")) {
          const toolSearch = toolDefs.find((tool) => tool.function?.name === "ToolSearch");
          assert.ok(
            toolSearch?.function?.description?.includes("present"),
            "present is advertised in Full profile (directly or via ToolSearch)",
          );
          return { toolCall: { name: "ToolSearch", arguments: { query: "select:present" } } };
        }
        presented = true;
        return {
          toolCall: {
            name: "present",
            arguments: {
              summary: "Wrote the report page.",
              deliverables: [
                { title: "Report page", path: join(workspace, "report.html"), kind: "artifact", action: "created" },
                { title: "Source", url: "https://example.com/source", kind: "link" },
              ],
            },
          },
        };
      }
      return { text: "Presented." };
    },
    { modelProperties: { promptProfile: "full" } },
  );
  const root = await mkdtemp(join(tmpdir(), "orvlet-present-agent-"));
  try {
    const { host } = harness;
    workspace = harness.home.workspace;
    await writeFile(join(workspace, "report.html"), "<h1>Report</h1>");
    const ack = await host.command("createSession", null, { workspaceId: workspace, config: { mode: "build" } });
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    await host.command("sendText", sessionId, { text: "Present the report" });
    await host.waitForAnswer(sessionId, "Presented.", 60_000);

    const response = await host.call("session/messages", { sessionId });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const messages = (response.result as { messages: MessageLike[] }).messages;
    const presentPart = messages
      .flatMap((message) => message.parts)
      .find((part) => part.type === "tool" && part.tool === "present");
    assert.equal(presentPart?.state?.status, "completed", JSON.stringify(presentPart));

    const store = createTaskOutputStore({ rootDir: join(root, "store") });
    assert.equal(
      await store.syncFromTranscript({
        workspaceKey: workspace,
        workspacePath: workspace,
        taskId: sessionId,
        title: "Present the report",
        messages,
      }),
      true,
    );
    const record = await store.listTaskOutputs({ workspaceKey: workspace, taskId: sessionId });
    assert.deepEqual(
      record?.outputs.map((output) => [output.kind, output.path ?? output.url, output.action]),
      [
        ["artifact", "report.html", "created"],
        ["link", "https://example.com/source", undefined],
      ],
    );
    const found = await store.searchOutputs({ workspaceKey: workspace, query: "report" });
    assert.equal(found[0]?.taskId, sessionId);

    const destination = join(root, "chosen");
    await mkdir(destination);
    const saved = await store.saveTaskOutputsToFolder({
      workspaceKey: workspace,
      taskId: sessionId,
      workspacePath: workspace,
      destination,
    });
    assert.deepEqual(saved.copied, ["report.html"]);
    assert.equal(await readFile(join(saved.folder, "report.html"), "utf8"), "<h1>Report</h1>");
  } finally {
    await harness.close();
    await rm(root, { recursive: true, force: true });
  }
});
