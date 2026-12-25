// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-memory-sensitive-and-import.test.ts
// (the runtime is loaded from the built @orvlet/core package: build it first after changes).
// specs/memory-sensitive-topics.md (row 1765) and specs/memory-import-export.md (row 1878) end to end
// through the real protocol agent over stdio, an isolated home and a scripted model: the model's
// sensitive save is refused by default, saved after Settings turns the switch on and listed for
// review, turning it off removes it, IDs and account numbers are refused always, and accepted
// import entries become memories.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { resolveProjectMemoryRoot } from "@orvlet/core";
import { requestText, startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
let memoryRoot = "";
let folderId = "";
const script: ModelStep[] = [];

const isExtraction = (body: Record<string, unknown>) => requestText(body).includes("memory extraction subagent");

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

async function session(): Promise<string> {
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

async function call(method: string, params: unknown): Promise<{ result?: Record<string, any>; error?: { code: number; message: string } }> {
  return (await harness.host.call(method, params)) as never;
}

const files = async () => (await readdir(memoryRoot).catch(() => [])).filter((name) => name.endsWith(".md") && name !== "MEMORY.md");
const retain = (name: string, content: string, extra: Record<string, unknown> = {}): ModelStep => ({
  toolCall: { name: "MemoryRetain", arguments: { name, description: "Note about the user", content, type: "user", ...extra } },
});

test("a sensitive save is refused by default, saved when Settings turns it on, reviewed, and removed when turned off", { timeout: 240_000 }, async () => {
  const task = await session();
  await turn(task, "Remember I have asthma.", [retain("asthma", "The user has asthma and carries an inhaler.")], "Could not save it.");
  assert.deepEqual(await files(), [], "nothing was written while the switch is off");
  const refusal = JSON.stringify(
    harness.model.turnRequests.filter((body) => !isExtraction(body)).at(-1)!.messages,
  );
  assert.match(refusal, /was not saved: it concerns health/u, "the model is told why, so it does not retry");

  let review = await call("memory/review", { folderId });
  assert.equal(review.result!.includeSensitive, false);

  const on = await call("memory/revise", { folderId, revision: { action: "setIncludeSensitive", enabled: true } });
  assert.equal(on.error, undefined, JSON.stringify(on.error));
  await turn(task, "Remember I have asthma, I do want that saved.", [retain("asthma", "The user has asthma and carries an inhaler.", { sensitive: ["health"] })], "Saved it.");
  assert.deepEqual(await files(), ["asthma.md"]);
  review = await call("memory/review", { folderId });
  assert.equal(review.result!.includeSensitive, true);
  assert.deepEqual(review.result!.sensitiveNotices.map((notice: { name: string }) => notice.name), ["asthma"]);
  assert.deepEqual(review.result!.memories.find((memory: { name: string }) => memory.name === "asthma").sensitive, ["health"]);

  // IDs and account numbers are never saved, whatever the switch says.
  await turn(task, "Remember my SSN.", [retain("ssn", "The user's SSN is 123-45-6789.")], "Not saved.");
  assert.deepEqual(await files(), ["asthma.md"]);
  assert.match(JSON.stringify(harness.model.turnRequests.filter((body) => !isExtraction(body)).at(-1)!.messages), /government ID number/u);

  const reviewed = await call("memory/revise", { folderId, revision: { action: "reviewSensitive", ids: "all" } });
  assert.match(String(reviewed.result!.message), /Marked 1 sensitive save as reviewed/u);
  assert.deepEqual((await call("memory/review", { folderId })).result!.sensitiveNotices, []);

  const off = await call("memory/revise", { folderId, revision: { action: "setIncludeSensitive", enabled: false } });
  assert.match(String(off.result!.message), /Removed 1 sensitive memory: asthma/u);
  assert.deepEqual(await files(), []);
});

test("Settings imports the entries the user accepted and reports the ones memory refuses", { timeout: 120_000 }, async () => {
  const imported = await call("memory/revise", {
    folderId,
    revision: {
      action: "importMemories",
      entries: [
        { description: "Prefers short answers", content: "Prefers short answers", type: "feedback" },
        { description: "Pays by card", content: "Card 4111 1111 1111 1111 is the default" },
      ],
    },
  });
  assert.equal(imported.error, undefined, JSON.stringify(imported.error));
  assert.match(String(imported.result!.message), /Saved 1 of 2 imported memories/u);
  assert.match(String(imported.result!.message), /financial account number/u);
  assert.deepEqual(await files(), ["prefers-short-answers.md"]);
  const invalid = await call("memory/revise", { folderId, revision: { action: "importMemories", entries: [] } });
  assert.equal(invalid.error !== undefined, true, "an empty import is refused");
});
