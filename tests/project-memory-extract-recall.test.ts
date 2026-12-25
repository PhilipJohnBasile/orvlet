// Run with: pnpm exec tsx --test tests/project-memory-extract-recall.test.ts
// Project memory end to end through the protocol agent (fake desktop Host, scripted model on
// 127.0.0.1, isolated home): after a turn in which the user asks to remember something, the
// background memory-extraction agent runs with the memory instructions, writes a memory file and the
// MEMORY.md index inside the project's memory directory (a write outside it is refused), and a new
// task of the same project receives that index in its context (recall); its own extraction sees the
// saved file in the memory manifest.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { startProtocolAgent, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

type Body = Record<string, unknown>;
const messages = (body: Body) => (body.messages as Array<{ role: string; content?: unknown }>) ?? [];
const allText = (body: Body) => JSON.stringify(messages(body));

test("a remembered fact is extracted into the memory directory and recalled by a new task", { timeout: 120_000 }, async () => {
  let memoryDir = "";
  let extractionRequests = 0;
  let outsideWrite = "";
  let laterExtractionPrompt = "";
  let retained = false;
  const mainRequests: Body[] = [];
  const responder = (body: Body): ModelStep => {
    const text = allText(body);
    if (text.includes("memory extraction subagent")) {
      extractionRequests += 1;
      assert.match(text, /Use MemoryRetain to save/u, "production extraction instructions name the supported write path");
      const last = messages(body).at(-1);
      if (process.env.ORVLET_TEST_TRACE) console.error("EXTRACT", extractionRequests, JSON.stringify(last).slice(0, 600));
      if (text.includes("What do you remember")) {
        // The second task's extraction sees the saved memory in its manifest; nothing new to save.
        laterExtractionPrompt = text;
        return { text: "Nothing to save." };
      }
      if (!memoryDir) {
        const match = /Contents of ([^\s"\\]+)\/MEMORY\.md|((?:\/[^\s"`'\\]+)+\/memory)\//u.exec(text);
        memoryDir = match?.[1] ?? match?.[2] ?? "";
        if (process.env.ORVLET_TEST_TRACE) console.error("MEMORY DIR", memoryDir, text.slice(0, 4000));
      }
      if (last?.role === "tool") {
        const results = messages(body).filter((message) => message.role === "tool").length;
        if (results === 1) {
          assert.match(String(last.content), /only Read, Grep, Glob/u, "the outside-folder write is denied");
          return { toolCall: { name: "MemoryRetain", arguments: { name: "build-command", description: "The project's build check is make ci-check", type: "project", content: "Run `make ci-check` to build and test this project." } } };
        }
        assert.match(String(last.content), /Saved memory/u, "the memory tool reports a successful durable write");
        retained = true;
        return { text: "Saved." };
      }
      // First, a write outside the memory directory, which the extraction agent may not do.
      outsideWrite = join(memoryDir, "..", "..", "escape.md");
      return { toolCall: { name: "Write", arguments: { file_path: outsideWrite, content: "should not be written" } } };
    }
    if (!((body.tools as unknown[] | undefined)?.length)) return { text: "Fixture title" };
    mainRequests.push(body);
    return { text: text.includes("What do you remember") ? "You run make ci-check." : "Noted." };
  };
  const harness = await startProtocolAgent(responder, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  // The user's Settings → Memory switch, as the Host reports it.
  harness.host.runtimePreferences = { nativeSearchEnhancementsEnabled: false, memoryEnabled: true };
  try {
    const newTask = async () => {
      const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "edit" } });
      assert.equal(ack.status, "accepted", JSON.stringify(ack));
      const sessionId = (ack.result as { sessionId: string }).sessionId;
      await harness.host.subscribe(sessionId);
      return sessionId;
    };
    const first = await newTask();
    await harness.host.command("sendText", first, { text: "Please remember that the build check for this project is make ci-check." });
    await harness.host.waitForAnswer(first, "Noted.");
    await harness.host.waitFor(() => retained && Boolean(memoryDir) && existsSync(join(memoryDir, "MEMORY.md")), 30_000, "the memory index to be written");
    assert.ok(extractionRequests >= 3);
    assert.ok(!existsSync(outsideWrite), "the extraction agent cannot write outside the memory directory");
    assert.ok(memoryDir.startsWith(harness.home.home), `the memory directory is in the isolated home: ${memoryDir}`);
    assert.match(readFileSync(join(memoryDir, "build-command.md"), "utf8"), /make ci-check/u);
    // The store keeps salience and undo journals beside its memory documents (specs/agent-memory.md).
    assert.ok(existsSync(join(memoryDir, ".memory-undo")), "MemoryRetain records undo data");
    assert.deepEqual(readdirSync(memoryDir).filter((name) => name !== ".memory-state.json" && name !== ".memory-undo" && !name.startsWith(".memory-value-index")).sort(), ["MEMORY.md", "build-command.md"]);
    // The first task's own requests did not carry a memory index yet.
    assert.ok(!allText(mainRequests[0]!).includes("Build command"), "no memory before extraction");

    const second = await newTask();
    await harness.host.command("sendText", second, { text: "What do you remember about building this project?" });
    await harness.host.waitForAnswer(second, "You run make ci-check.");
    const recall = mainRequests.at(-1)!;
    const recallText = JSON.stringify(recall);
    assert.ok(recallText.includes(`Contents of ${join(memoryDir, "MEMORY.md")}`), "the new task's context names the memory index");
    assert.match(recallText, /\[Build command\]\(build-command\.md\)/u, "and carries its contents");
    await harness.host.waitFor(() => laterExtractionPrompt !== "", 30_000, "the second task's extraction");
    assert.match(laterExtractionPrompt, /## Existing memory files/u);
    assert.match(laterExtractionPrompt, /\[project\] build-command\.md \([^)]+\): The project's build check is make ci-check/u, "the manifest lists the saved memory with its type and description");
    assert.deepEqual(readdirSync(memoryDir).filter((name) => name !== ".memory-state.json" && name !== ".memory-undo" && !name.startsWith(".memory-value-index")).sort(), ["MEMORY.md", "build-command.md"], "nothing new was written");
  } finally {
    await harness.close();
  }
});
