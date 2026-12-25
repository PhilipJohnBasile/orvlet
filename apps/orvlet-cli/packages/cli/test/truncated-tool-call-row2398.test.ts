// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/truncated-tool-call-row2398.test.ts
// Row 2398 (specs/tool-input-repair.md) through the built `orvlet exec` and a scripted loopback model that streams
// tool-call arguments cut off mid-JSON: an unambiguous cut is repaired and the tool runs; an ambiguous one is
// refused to the model and the tool does not run. Needs the CLI bundle built.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createIsolatedHome, runCli, startFakeModel, type ModelResponder } from "./headless-harness.ts";

async function withCli(
  responder: ModelResponder,
  body: (context: Awaited<ReturnType<typeof createIsolatedHome>> & { model: Awaited<ReturnType<typeof startFakeModel>> }) => Promise<void>,
) {
  const model = await startFakeModel(responder);
  const home = await createIsolatedHome(model.port, { contextWindow: 200_000, promptProfile: "full" });
  try {
    await body({ ...home, model });
  } finally {
    await model.close();
    await home.cleanup();
  }
}

function todoRows(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath);
  try {
    return (db.prepare("select content from todo order by position").all() as Array<{ content: string }>).map((row) => row.content.split("\u001e")[0]!);
  } finally {
    db.close();
  }
}

function lastToolResult(body: Record<string, unknown>): string {
  const messages = (body.messages as Array<{ role: string; content?: unknown }> | undefined) ?? [];
  const tool = messages.filter((message) => message.role === "tool").at(-1);
  return typeof tool?.content === "string" ? tool.content : JSON.stringify(tool?.content ?? "");
}

test("arguments cut off after a complete item are repaired and the tool runs", async () => {
  const raw = '{"todos":[{"content":"Write the report","status":"pending","priority":"high"}';
  await withCli(
    (_body, index) => (index === 0 ? { toolCall: { name: "TodoWrite", arguments: raw } } : { text: "Recorded." }),
    async ({ env, workspace, model }) => {
      const result = await runCli(["exec", "--cwd", workspace, "--json", "Plan"], { env, cwd: workspace });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(todoRows(env.ORVLET_SESSION_DB_PATH!), ["Write the report"]);
      assert.match(lastToolResult(model.turnRequests[1]!), /"total":\s*1/u);
    },
  );
});

test("arguments cut off where the meaning is ambiguous are refused to the model and the tool does not run", async () => {
  await withCli(
    (_body, index) => (index === 0 ? { toolCall: { name: "TodoWrite", arguments: '{"todos":' } } : { text: "Sorry." }),
    async ({ env, workspace, model }) => {
      const result = await runCli(["exec", "--cwd", workspace, "--json", "Plan"], { env, cwd: workspace });
      assert.equal(result.code, 0, result.stderr);
      assert.match(lastToolResult(model.turnRequests[1]!), /The tool was not run/u);
      assert.deepEqual(todoRows(env.ORVLET_SESSION_DB_PATH!), []);
    },
  );
});
