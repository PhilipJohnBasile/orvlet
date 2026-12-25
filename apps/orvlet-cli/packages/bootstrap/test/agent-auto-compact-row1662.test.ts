// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/agent-auto-compact-row1662.test.ts
// (loads the built @orvlet/core: build it first after changes).
// specs/agent-profiles.md "Automatic compaction" (ledger row 1662): a real app, a real SQLite
// session store and a scripted loopback model that reports prompt sizes from the request. A
// custom agent with `autoCompact: 2000` compacts during its own run while the parent task (global
// threshold) does not; the same agent without the field never compacts.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel, type ModelStep } from "./acp-harness.ts";

const SUMMARY_MARKERS = ["Produce a thorough handoff summary of the conversation", "Quoted conversation data, pass "];
let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
const script: ModelStep[] = [];
/** Index (into script consumption order) of every summary request. */
const summaries: Array<{ afterStep: number }> = [];
let consumed = 0;

function isSummary(body: Record<string, unknown>): boolean {
  const text = JSON.stringify(body);
  return SUMMARY_MARKERS.some((marker) => text.includes(marker));
}

const SUMMARY: ModelStep = { text: ["<analysis>Reads.</analysis><summary>The agent read the notes.</summary>"] };

before(async () => {
  model = await startFakeModel([], {
    reportPromptTokensFromBody: true,
    respond: (body) => {
      // Background memory extraction after a turn is not part of the scripted conversation.
      if (JSON.stringify(body).includes("memory extraction subagent")) return { text: ["Nothing to remember."] };
      if (isSummary(body)) {
        summaries.push({ afterStep: consumed });
        return SUMMARY;
      }
      consumed += 1;
      return script.shift() ?? { text: ["Done."] };
    },
    respondWithoutTools: (body) => {
      if (!isSummary(body)) return undefined;
      summaries.push({ afterStep: consumed });
      return SUMMARY;
    },
  });
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 131_072, promptProfile: "full" } });
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  const agents = join(home.workspace, ".orvlet", "agents");
  await mkdir(agents, { recursive: true });
  const body = "Read every note file you are given, one at a time, then say done.";
  // 2000 tokens: above the kept-tail budget arithmetic of row 2580 (half the trigger is kept,
  // a quarter of growth is needed before repeating), so each note round can be compacted in
  // turn without tripping the rapid-refill breaker; at 1000 the breaker correctly stops a run
  // whose every tool output alone refills the whole threshold.
  await writeFile(
    join(agents, "note-reader.md"),
    `---\nname: note-reader\ndescription: Reads note files\nautoCompact: "2000"\n---\n${body}\n`,
  );
  await writeFile(
    join(agents, "plain-reader.md"),
    `---\nname: plain-reader\ndescription: Reads note files without its own threshold\n---\n${body}\n`,
  );
  for (let index = 1; index <= 4; index += 1) {
    await writeFile(join(home.workspace, `note-${index}.txt`), `note ${index}: ${"lorem ipsum dolor sit amet ".repeat(60)}\n`);
  }
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

async function createApp() {
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "yolo" } as never,
  });
}

function delegate(agentType: string, answer: string): void {
  script.push({
    toolCall: {
      id: `call_${agentType}`,
      name: "Agent",
      arguments: { subagent_type: agentType, description: "Read the notes", prompt: "Read note-1.txt to note-4.txt." },
    },
  });
  for (let index = 1; index <= 4; index += 1) {
    script.push({
      toolCall: { id: `call_${agentType}_read_${index}`, name: "Read", arguments: { file_path: join(home.workspace, `note-${index}.txt`) } },
    });
  }
  script.push({ text: ["Subagent: done."] }, { text: [answer] });
}

test("an agent with its own low threshold compacts during its run; the parent does not", { timeout: 120_000 }, async () => {
  const app = await createApp();
  try {
    summaries.length = 0;
    consumed = 0;
    delegate("note-reader", "Main: the notes were read.");
    const result = await app.submitPrompt({ text: "Ask the note reader to read the notes." });
    assert.equal(result.response, "Main: the notes were read.");
    assert.ok(summaries.length >= 1, "the subagent compacted at its own 2000-token threshold");
    // Steps: 1 parent (Agent call), 2-6 child (4 reads + answer), 7 parent answer. Every summary
    // request happens while the child runs, never before the parent's final answer request.
    for (const summary of summaries) {
      assert.ok(summary.afterStep >= 2 && summary.afterStep <= 6, `summary during the child run: ${JSON.stringify(summaries)}`);
    }
  } finally {
    await app.close();
  }
});

test("the same agent without autoCompact uses the global threshold and does not compact", { timeout: 120_000 }, async () => {
  const app = await createApp();
  try {
    summaries.length = 0;
    consumed = 0;
    delegate("plain-reader", "Main: read without compaction.");
    const result = await app.submitPrompt({ text: "Ask the plain reader to read the notes." });
    assert.equal(result.response, "Main: read without compaction.");
    assert.deepEqual(summaries, [], "no compaction under the global threshold");
  } finally {
    await app.close();
  }
});
