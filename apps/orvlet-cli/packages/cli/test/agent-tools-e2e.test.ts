// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/agent-tools-e2e.test.ts
// Model-facing agent tools through the built `orvlet exec` against a scripted model on 127.0.0.1
// in an isolated home: TodoWrite/TodoRead (session todo store and the plan projection the desktop
// renders), and the built-in /init prompt command writing AGENTS.md. Needs the CLI bundle built.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { extractPlanStepsFromToolInput, extractPlanStepsFromToolOutput } from "@orvlet/shared";
import { createIsolatedHome, runCli, startFakeModel, type ModelResponder } from "./headless-harness.ts";

async function withCli(
  responder: ModelResponder,
  body: (context: Awaited<ReturnType<typeof createIsolatedHome>> & { model: Awaited<ReturnType<typeof startFakeModel>> }) => Promise<void>,
) {
  const model = await startFakeModel(responder);
  // The full prompt profile offers every registered tool (a loopback fixture defaults to compact).
  const home = await createIsolatedHome(model.port, { contextWindow: 200_000, promptProfile: "full" });
  try {
    await body({ ...home, model });
  } finally {
    await model.close();
    await home.cleanup();
  }
}

type ChatMessage = { role: string; content?: unknown; tool_call_id?: string };

function messagesOf(body: Record<string, unknown>): ChatMessage[] {
  return (body.messages as ChatMessage[] | undefined) ?? [];
}

function lastToolResult(body: Record<string, unknown>): string {
  const tool = messagesOf(body).filter((message) => message.role === "tool").at(-1);
  return typeof tool?.content === "string" ? tool.content : JSON.stringify(tool?.content ?? "");
}

function jsonEvents(stdout: string): Record<string, unknown>[] {
  return stdout
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const TODOS = [
  { content: "Read the parser", status: "completed", priority: "high" },
  { content: "Fix the off-by-one", status: "in_progress", priority: "high" },
  { content: "Add a regression test", status: "pending", priority: "medium" },
];

test("TodoWrite stores the list in the session, TodoRead returns it, and the plan projection reads it", async () => {
  await withCli(
    (_body, index) =>
      index === 0
        ? { toolCall: { name: "TodoWrite", arguments: { todos: TODOS } } }
        : index === 1
          ? { toolCall: { name: "TodoRead", arguments: {} } }
          : { text: "Plan recorded." },
    async ({ env, workspace, model }) => {
      const result = await runCli(["exec", "--cwd", workspace, "--json", "Plan the fix"], { env, cwd: workspace });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(model.turnRequests.length, 3);

      // The model sees the write summary, then the stored list on read.
      const written = lastToolResult(model.turnRequests[1]!);
      assert.match(written, /"total":\s*3/u);
      assert.match(written, /"inProgress":\s*1/u);
      const read = lastToolResult(model.turnRequests[2]!);
      for (const todo of TODOS) assert.ok(read.includes(todo.content), read);

      // Persisted in the session store (the todo table), in order.
      const db = new DatabaseSync(env.ORVLET_SESSION_DB_PATH!);
      try {
        const rows = db.prepare("select content, status, priority from todo order by position").all() as Array<Record<string, string>>;
        assert.deepEqual(
          // Row 2159 appends the step identity after a record separator; the visible text is what the model wrote.
          rows.map((row) => [row.content.split("\u001e")[0], row.status, row.priority]),
          TODOS.map((todo) => [todo.content, todo.status, todo.priority]),
        );
      } finally {
        db.close();
      }

      // The desktop plan renderer's projection (ToolCallBlocks/renderers/todo.tsx) reads the call.
      const events = jsonEvents(result.stdout);
      const serialized = JSON.stringify(events);
      assert.match(serialized, /TodoWrite/u);
      const fromInput = extractPlanStepsFromToolInput({ title: "TodoWrite", input: { todos: TODOS } });
      assert.deepEqual(fromInput?.map((step) => [step.title, step.status]), TODOS.map((todo) => [todo.content, todo.status]));
      const fromOutput = extractPlanStepsFromToolOutput({ title: "TodoRead", output: read });
      assert.deepEqual(fromOutput?.map((step) => step.status), ["completed", "in_progress", "pending"]);
    },
  );
});

test("/init sends the built-in instruction prompt and the model's Write creates AGENTS.md", async () => {
  await withCli(
    (body, index) => {
      if (index === 0) {
        return { toolCall: { name: "Read", arguments: { file_path: "package.json" } } };
      }
      if (index === 1) {
        const target = /Instruction file: (\S+AGENTS\.md)/u.exec(JSON.stringify(messagesOf(body)))?.[1];
        return {
          toolCall: {
            name: "Write",
            arguments: { file_path: target ?? "AGENTS.md", content: "# Agent instructions\n\nRun `npm test` before committing.\n" },
          },
        };
      }
      return { text: "Created AGENTS.md with build and test commands." };
    },
    async ({ env, workspace, model }) => {
      await writeFile(join(workspace, "package.json"), '{"scripts":{"test":"node --test"}}');
      const result = await runCli(["exec", "--cwd", workspace, "--mode", "edit", "/init"], { env, cwd: workspace });
      assert.equal(result.code, 0, result.stderr);
      const firstPrompt = JSON.stringify(messagesOf(model.turnRequests[0]!));
      assert.match(firstPrompt, /You are running Orvlet's built-in \/init command/u);
      assert.ok(firstPrompt.includes(join(workspace, "AGENTS.md").replaceAll("\\", "\\\\")), "the prompt names the workspace AGENTS.md");
      assert.equal(
        await readFile(join(workspace, "AGENTS.md"), "utf8"),
        "# Agent instructions\n\nRun `npm test` before committing.\n",
      );
      assert.match(result.stdout, /Created AGENTS\.md/u);
      // The model inspected the repository first (the Read result reached it).
      assert.match(lastToolResult(model.turnRequests[1]!), /node --test/u);
    },
  );
});
