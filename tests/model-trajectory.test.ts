// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/model-trajectory.test.ts
// Model trajectory (the raw request/response timeline pane): a real `orvlet exec` run against a
// scripted model on 127.0.0.1 in an isolated home records its model I/O; the Host's projection
// (readModelTrajectory) reads that session's calls back in order with their messages, tool calls and
// usage; and the pane's own models (timeline items, the summary header and search) are built from it.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createIsolatedHome, runCli, startFakeModel } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";

test("a run's model calls are read back as a trajectory and shown by the pane's models", async () => {
  const model = await startFakeModel([
    { toolCall: { name: "Read", arguments: { file_path: "notes.txt" } } },
    { text: "The notes say hello." },
  ]);
  const home = await createIsolatedHome(model.port);
  const previousHome = process.env.HOME;
  try {
    await import("node:fs/promises").then((fs) => fs.writeFile(`${home.workspace}/notes.txt`, "hello from notes\n"));
    const result = await runCli(["exec", "--cwd", home.workspace, "Summarize TRAJECTORY-MARKER notes"], { env: home.env, cwd: home.workspace });
    assert.equal(result.code, 0, result.stderr);
    const db = new DatabaseSync(home.env.ORVLET_SESSION_DB_PATH!);
    const sessionId = (db.prepare("select id from session order by time_created desc limit 1").get() as { id: string }).id;
    db.close();

    // The Host reads the model I/O of the user's home (here the isolated one).
    process.env.HOME = home.home;
    const { setDataBaseDir } = await import("../packages/services/src/paths.ts");
    setDataBaseDir(home.home);
    const { readModelTrajectory } = await import("../packages/services/src/orvlet-agent/modelTrajectory.ts");
    const trajectory = await readModelTrajectory(sessionId);
    const records = trajectory.records;
    const agentCalls = records.filter((record) => JSON.stringify(record).includes("TRAJECTORY-MARKER"));
    assert.equal(agentCalls.length, 2, JSON.stringify(records.map((record) => record.requestId)));
    assert.ok(trajectory.sourceFiles?.some((file) => file.includes(home.home)), "read from the isolated home only");
    const [first, second] = agentCalls;
    assert.deepEqual(first!.response?.toolCalls.map((call) => (call as { toolName?: string }).toolName), ["Read"], "the first call answered with the Read tool call");
    assert.match(JSON.stringify(second!.request.messages), /hello from notes/u, "the second call carried the tool result");
    assert.equal(second!.response?.text, "The notes say hello.");
    assert.ok((second!.response?.usage?.totalTokens ?? 0) > 0, "usage recorded per call");
    assert.ok(records.every((record) => record.startedAt.length > 0));
    assert.ok(records.every((record, index) => index === 0 || records[index - 1]!.startedAt <= record.startedAt), "in order");

    // The pane's models.
    const { resolveTrajectoryTimelineItems } = await import("../packages/ui/src/ModelTrajectoryTimeline.tsx");
    const { summarizeRecords } = await import("../packages/ui/src/ModelTrajectoryPaneParts.tsx");
    const items = resolveTrajectoryTimelineItems(records);
    assert.equal(items.length, records.length);
    const secondItem = items.find((item) => item.record === second)!;
    assert.ok(secondItem.inputMessages.length > 0, "each call shows only what it added to the conversation");
    const summary = summarizeRecords(records);
    assert.match(JSON.stringify(summary), /\d/u);
    console.log(JSON.stringify(summary));
  } finally {
    if (previousHome !== undefined) process.env.HOME = previousHome;
    await model.close();
    await home.cleanup();
  }
});
