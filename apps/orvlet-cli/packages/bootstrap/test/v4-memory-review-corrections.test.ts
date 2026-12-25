// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-memory-review-corrections.test.ts
// (the runtime is loaded from the built @orvlet/core and @orvlet/adapters packages: build them first
// after changes). Time-aware memory review end to end (specs/memory-review-corrections.md) through
// the real protocol agent over stdio, an isolated home and a scripted model on 127.0.0.1:
// - a dated memory the model saved is recalled as past;
// - Settings' memory/review lists it with its time label and source task, and memory/revise deletes it;
// - the running task's next request no longer carries it (its recalled block is redacted and the
//   index reloaded) without a restart;
// - a new task's index labels a past trip, a phrase exclusion hides a memory and refuses the
//   model's write, and folder ids outside the projects folder are refused.
import assert from "node:assert/strict";
import { readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { resolveProjectMemoryRoot } from "@orvlet/core";
import { requestText, startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
let memoryRoot = "";
let folderId = "";
const script: ModelStep[] = [];

function isExtraction(body: Record<string, unknown>): boolean {
  return requestText(body).includes("memory extraction subagent");
}

function isoDate(offsetDays: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

before(async () => {
  harness = await startProtocolAgent(
    (body) => (isExtraction(body) ? { text: "Nothing to save." } : (script.shift() ?? { text: "Done." })),
    { modelProperties: { promptProfile: "full" } },
  );
  harness.host.runtimePreferences = { nativeSearchEnhancementsEnabled: false, memoryEnabled: true };
  memoryRoot = resolveProjectMemoryRoot({ cliStorageRoot: join(harness.home.home, ".orvlet", "cli"), workspacePath: harness.home.workspace });
  folderId = basename(dirname(memoryRoot));
});

after(async () => {
  await harness.close();
});

async function newSession(): Promise<string> {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  return sessionId;
}

async function turn(sessionId: string, text: string, steps: ModelStep[], answer: string): Promise<void> {
  script.push(...steps, { text: answer });
  const sent = await harness.host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, answer, 30_000);
}

function mainRequests(): Record<string, unknown>[] {
  return harness.model.turnRequests.filter((body) => !isExtraction(body));
}

async function call(method: string, params: unknown): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  return (await harness.host.call(method, params)) as never;
}

test("Settings deletes a recalled, dated memory and the running task drops it at its next message", { timeout: 180_000 }, async () => {
  const start = isoDate(-12);
  const end = isoDate(-5);
  const task = await newSession();
  await turn(
    task,
    "Please remember my Tokyo trip for the design offsite.",
    [
      {
        toolCall: {
          name: "MemoryRetain",
          arguments: {
            name: "tokyo-trip",
            description: "Trip to Tokyo for the design offsite",
            content: "The offsite is at the Shibuya studio.",
            type: "project",
            eventStart: start,
            eventEnd: end,
          },
        },
      },
    ],
    "Saved the trip.",
  );
  const before = mainRequests().length;
  await turn(task, "Where was the offsite?", [{ toolCall: { name: "MemoryRecall", arguments: { query: "Tokyo offsite" } } }], "At the studio you saved.");
  const afterRecall = requestText(mainRequests()[before + 1]!);
  assert.match(afterRecall, /Shibuya studio/u);
  assert.match(afterRecall, /when=\\"past\\" event=\\"[0-9-]+\/[0-9-]+\\"/u, "the recalled trip is labelled past");
  assert.match(afterRecall, new RegExp(`Time: past: ended ${end}`, "u"));

  const review = await call("memory/review", { folderId });
  assert.equal(review.error, undefined, JSON.stringify(review.error));
  const entry = (review.result!.memories as Array<Record<string, unknown>>).find((candidate) => candidate.name === "tokyo-trip")!;
  assert.equal((entry.event as { state: string }).state, "past");
  assert.equal(entry.originTaskId, task, "the source trace names the task that saved it");

  const deleted = await call("memory/revise", { folderId, revision: { action: "delete", names: ["tokyo-trip"] } });
  assert.equal(deleted.error, undefined, JSON.stringify(deleted.error));
  assert.match(String(deleted.result!.message), /Deleted tokyo-trip permanently/u);
  assert.ok(!(await readdir(memoryRoot)).includes("tokyo-trip.md"));

  const beforeNext = mainRequests().length;
  await turn(task, "Anything else I asked you to remember?", [], "Nothing else.");
  const nextBody = mainRequests()[beforeNext]!;
  const next = requestText(nextBody);
  // The conversation itself (the user's words and the model's own MemoryRetain call) is the source
  // record and stays; what memory delivered (the recalled block, the index line) is gone.
  const toolResults = (nextBody.messages as Array<{ role: string; content: unknown }>)
    .filter((message) => message.role === "tool")
    .map((message) => JSON.stringify(message.content));
  assert.ok(toolResults.length >= 2, "the earlier tool results are still in the history");
  assert.ok(toolResults.every((content) => !/Shibuya/u.test(content)), "the recalled memory left the running task's context");
  assert.match(next, /recalled_memory_revoked name=\\"tokyo-trip\\"/u);
  assert.doesNotMatch(next, /<recalled_memory name=\\"tokyo-trip\\"/u);
  assert.doesNotMatch(next, /tokyo-trip\.md/u, "the reloaded index no longer links it");
});

test("a new task's index labels a past trip; a phrase exclusion hides a memory and refuses the model's write", { timeout: 180_000 }, async () => {
  const end = isoDate(-3);
  await writeFile(
    join(memoryRoot, "berlin-trip.md"),
    `---\nname: berlin-trip\ndescription: Trip to Berlin\nmetadata:\n  type: project\n  eventStart: ${isoDate(-6)}\n  eventEnd: ${end}\n---\n\nBerlin client visit.\n`,
  );
  await writeFile(join(memoryRoot, "falcon-budget.md"), "---\nname: falcon-budget\ndescription: Project Falcon budget\n---\n\nProject Falcon has a fixed budget.\n");
  await writeFile(join(memoryRoot, "MEMORY.md"), "- [Berlin trip](berlin-trip.md) — Trip to Berlin\n- [Falcon budget](falcon-budget.md) — Project Falcon budget\n");
  const excluded = await call("memory/revise", { folderId, revision: { action: "exclude", exclusion: { kind: "phrase", phrase: "Project Falcon" } } });
  assert.equal(excluded.error, undefined, JSON.stringify(excluded.error));

  const task = await newSession();
  const before = mainRequests().length;
  const extractionsBefore = harness.model.turnRequests.filter(isExtraction).length;
  await turn(
    task,
    "Note that Project Falcon moved to Q3.",
    [{ toolCall: { name: "MemoryRetain", arguments: { name: "falcon-schedule", description: "Project Falcon schedule", content: "Project Falcon moved to Q3." } } }],
    "Noted.",
  );
  const first = requestText(mainRequests()[before]!);
  assert.match(first, new RegExp(`berlin-trip\\.md\\) — Trip to Berlin \\[past: ended ${end}`, "u"));
  assert.match(first, /Today is \d{4}-\d{2}-\d{2} \(local date\)\./u);
  assert.doesNotMatch(first, /falcon-budget|fixed budget/u, "the excluded memory is not in the request");
  assert.match(requestText(mainRequests()[before + 1]!), /asked not to remember anything about \\"Project Falcon\\"/u);
  assert.ok(!(await readdir(memoryRoot)).includes("falcon-schedule.md"));
  // The extraction request says exclusions exist without naming them and leaves the hidden memory
  // out of its file list.
  await harness.host.waitFor(() => harness.model.turnRequests.filter(isExtraction).length > extractionsBefore, 30_000, "the extraction run");
  const extraction = requestText(harness.model.turnRequests.filter(isExtraction)[extractionsBefore]!);
  assert.match(extraction, /The user excluded some topics from memory or deleted some memories/u);
  assert.doesNotMatch(extraction, /falcon-budget|fixed budget/u);
  assert.match(extraction, /berlin-trip\.md/u, "shown memories are still listed");

  const refused = await call("memory/review", { folderId: "../escape-0123456789abcdef" });
  assert.ok(refused.error, "a folder id outside the projects folder is refused");
  const missing = await call("memory/review", { folderId: "missing-0123456789abcdef" });
  assert.match(String(missing.error?.message), /no memory folder/u);
});

test("a task the user excluded as a memory source is no longer extracted", { timeout: 180_000 }, async () => {
  const extractions = () => harness.model.turnRequests.filter(isExtraction).length;
  // Control: an ordinary task's turn is extracted after it ends.
  const control = await newSession();
  const beforeControl = extractions();
  await turn(control, "We review pull requests every Monday morning with the whole team.", [], "Understood.");
  await harness.host.waitFor(() => extractions() > beforeControl, 30_000, "the control task's extraction");

  const excludedTask = await newSession();
  const excluded = await call("memory/revise", { folderId, revision: { action: "exclude", exclusion: { kind: "task", taskId: excludedTask } } });
  assert.equal(excluded.error, undefined, JSON.stringify(excluded.error));
  const beforeExcluded = extractions();
  await turn(excludedTask, "Our staging database is restored from backups every Friday night.", [], "Got it.");
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.equal(extractions(), beforeExcluded, "the excluded task's conversation was not extracted");
});
