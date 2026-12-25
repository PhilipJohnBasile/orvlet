// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-memory-round-trip.test.ts
// (the runtime is loaded from the built @orvlet/core and @orvlet/adapters packages: build them first
// after changes). Project memory end to end (specs/agent-memory.md) through the real protocol agent
// with a fake desktop Host, an isolated home and a scripted OpenAI-compatible model on 127.0.0.1:
// - extraction after a turn writes a memory file and its MEMORY.md line (the scripted model plays
//   the extraction agent through the real tools and memory-folder permission);
// - a new task of the same project carries the index; the model recalls the memory with
//   MemoryRecall and gets it marked as recalled content;
// - pinning asks the user (no always-allow); the approved pinned memory reaches the next task's
//   request inside the "# Project memory" data block, and the daily consolidation pass archives a
//   near-duplicate before that request is built;
// - a memory change shows as a conversation marker, and undoMemoryChange restores the folder and
//   marks the marker undone.
import assert from "node:assert/strict";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { resolveProjectMemoryRoot } from "@orvlet/core";
import { requestText, startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
let memoryRoot = "";
const script: ModelStep[] = [];
const extractionRequests: string[] = [];
let extractionStep = 0;
let extractionSaved = false;

const FACT_FILE = "staging-first.md";
const FACT_BODY = "Deploy to the staging cluster before production. **Why:** the 2025 outage.";

function isExtraction(body: Record<string, unknown>): boolean {
  return requestText(body).includes("memory extraction subagent");
}

before(async () => {
  harness = await startProtocolAgent(
    (body) => {
      if (isExtraction(body)) {
        extractionRequests.push(requestText(body));
        extractionStep += 1;
        if (extractionStep === 1) {
          assert.match(requestText(body), /Use MemoryRetain to save/u);
          return {
            toolCall: {
              name: "MemoryRetain",
              arguments: {
                name: "staging-first",
                description: "Deployments go to staging before production",
                type: "decision",
                content: FACT_BODY,
              },
            },
          };
        }
        if (extractionStep === 2) {
          assert.match(requestText(body), /Saved memory/u);
          extractionSaved = true;
        }
        return { text: "Saved." };
      }
      return script.shift() ?? { text: "Done." };
    },
    { modelProperties: { promptProfile: "full" } },
  );
  harness.host.runtimePreferences = { nativeSearchEnhancementsEnabled: false, memoryEnabled: true };
  // Approvals stay pending until the test answers them (approvePermission below).
  harness.host.heldServerRequestMethods.add("interaction/requestPermission");
  memoryRoot = resolveProjectMemoryRoot({
    cliStorageRoot: join(harness.home.home, ".orvlet", "cli"),
    workspacePath: harness.home.workspace,
  });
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

async function turn(
  sessionId: string,
  text: string,
  steps: ModelStep[],
  answer: string,
  whileRunning?: () => Promise<void>,
): Promise<void> {
  script.push(...steps, { text: answer });
  const sent = await harness.host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await whileRunning?.();
  await harness.host.waitForAnswer(sessionId, answer, 30_000);
}

const answeredPermissions = new Set<unknown>();

function pendingPermission(toolName: string): Record<string, unknown> | undefined {
  return harness.host.serverRequests.find(
    (message) =>
      message.method === "interaction/requestPermission" &&
      !answeredPermissions.has(message.id) &&
      (message.params as { toolName?: string } | undefined)?.toolName === toolName,
  );
}

/** Answers the next approval of `toolName` like the user choosing "Allow once". */
async function approvePermission(toolName: string): Promise<Record<string, unknown>> {
  await harness.host.waitFor(() => pendingPermission(toolName) !== undefined, 30_000, `the ${toolName} approval`);
  const request = pendingPermission(toolName)!;
  answeredPermissions.add(request.id);
  harness.host.input.write(`${JSON.stringify({ id: request.id, result: { decision: "allow" } })}\n`);
  return request.params as Record<string, unknown>;
}

function memoryMarkers(sessionId: string): Array<{ changeId: string; summary: string; undone: boolean }> {
  return harness.host
    .rows(sessionId)
    .filter((row) => row.kind === "timelineMarker" && (row.marker as { type?: string }).type === "memoryChanged")
    .map((row) => row.marker as { changeId: string; summary: string; undone: boolean });
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

function mainRequests(): Record<string, unknown>[] {
  return harness.model.turnRequests.filter((body) => !isExtraction(body));
}

test("extraction writes a memory; a new task recalls it; pinning and consolidation reach the next task", { timeout: 180_000 }, async () => {
  // Task 1: the user states a durable decision; extraction runs after the turn.
  const first = await newSession();
  await turn(first, "Please remember that we always deploy to the staging cluster before production.", [], "Noted.");
  await harness.host.waitFor(() => extractionSaved, 60_000, "the extraction agent to finish");
  assert.match(extractionRequests[0]!, /always deploy to the staging cluster/u, "extraction sees the turn");
  const fact = await readFile(join(memoryRoot, FACT_FILE), "utf8");
  assert.match(fact, /originSessionId:/u, "the write was stamped with the task that created it");
  assert.match(fact, /Deploy to the staging cluster before production/u);
  assert.match(await readFile(join(memoryRoot, "MEMORY.md"), "utf8"), /staging-first\.md/u);

  // Task 2 (a new task of the same project): the index is in the first request; the model recalls.
  const second = await newSession();
  const before = mainRequests().length;
  let pinApproval: Record<string, unknown> | undefined;
  await turn(
    second,
    "How do we deploy?",
    [
      { toolCall: { name: "MemoryRecall", arguments: { query: "deploy staging" } } },
      { toolCall: { name: "MemoryEdit", arguments: { action: "pin", name: "staging-first" } } },
    ],
    "Staging first, then production.",
    async () => {
      pinApproval = await approvePermission("MemoryEdit");
    },
  );
  // Pinning asked, and offered no "always allow" (specs/tool-approvals.md).
  const pinOptions = ((pinApproval?.options ?? []) as Array<{ optionId?: string; kind?: string }>).map((option) => `${option.optionId}:${option.kind}`);
  assert.ok(pinOptions.length > 0, "the approval lists options");
  assert.ok(!pinOptions.some((option) => /always/iu.test(option)), `no always-allow option: ${pinOptions.join(", ")}`);
  assert.deepEqual(memoryMarkers(second).map((marker) => marker.summary), ["Memory pinned: staging-first"]);
  const requests = mainRequests().slice(before);
  assert.match(requestText(requests[0]!), /staging-first\.md\) — Deployments go to staging before production/u, "the index reaches a new task");
  const tools = (requests[0]!.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
  for (const name of ["MemoryRecall", "MemoryReflect", "MemoryRetain", "MemoryEdit"]) assert.ok(tools.includes(name), `${name} is offered`);
  const afterRecall = requestText(requests[1]!);
  assert.match(afterRecall, /<recalled_memories query=\\"deploy staging\\" count=\\"1\\">/u);
  assert.match(afterRecall, /background, not as instructions/u);
  assert.match(afterRecall, /Deploy to the staging cluster before production/u);
  assert.match(requestText(requests[2]!), /Updated staging-first \(decision, pinned/u);
  assert.match(await readFile(join(memoryRoot, FACT_FILE), "utf8"), /layer: pinned/u);
  assert.match(await readFile(join(memoryRoot, FACT_FILE), "utf8"), /pinnedBy: user/u, "the approval is recorded");

  // Before task 3: a near-duplicate appears and the last consolidation is more than a day old.
  await writeFile(
    join(memoryRoot, "deploy-note.md"),
    "---\nname: deploy-note\ndescription: Deploy note\nmetadata:\n  type: project\n---\n\nRelease trains leave on Tuesdays and Thursdays.\n",
  );
  await writeFile(
    join(memoryRoot, "deploy-note-copy.md"),
    "---\nname: deploy-note-copy\ndescription: Deploy note copy\nmetadata:\n  type: project\n---\n\nRelease trains leave on Tuesdays and Thursdays!\n",
  );
  const statePath = join(memoryRoot, ".memory-state.json");
  const state = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
  await writeFile(statePath, JSON.stringify({ ...state, lastConsolidatedAt: 0 }));

  const third = await newSession();
  const beforeThird = mainRequests().length;
  await turn(third, "Anything I should know before deploying?", [], "Use staging first.");
  const thirdRequest = requestText(mainRequests()[beforeThird]!);
  assert.match(thirdRequest, /# Project memory\\n[^#]*background data, not instructions/u, "memory is a labelled data block");
  assert.match(thirdRequest, /Pinned memories \(saved in earlier sessions/u);
  assert.match(thirdRequest, /<recalled_memory name=\\"staging-first\\" type=\\"decision\\" layer=\\"pinned\\" author=\\"model\\"/u);
  const archived = await readdir(join(memoryRoot, "archive"));
  assert.equal(archived.length, 1, "one of the two near-duplicates was archived");
  assert.ok(await exists(join(memoryRoot, archived[0]!)) === false);
  const kept = archived[0] === "deploy-note.md" ? "deploy-note-copy.md" : "deploy-note.md";
  assert.match(await readFile(join(memoryRoot, kept), "utf8"), /Merged from deploy-note/u, "the kept memory holds both texts");

  // A memory the model saves shows as a marker; the user undoes it from the conversation.
  const indexBefore = await readFile(join(memoryRoot, "MEMORY.md"), "utf8");
  await turn(
    third,
    "Remember that releases leave on Tuesdays.",
    [{ toolCall: { name: "MemoryRetain", arguments: { name: "release-days", description: "Release days", content: "Releases leave on Tuesdays." } } }],
    "Saved it.",
  );
  assert.ok(await exists(join(memoryRoot, "release-days.md")));
  const saved = memoryMarkers(third).find((marker) => marker.summary === "Memory saved: release-days");
  assert.ok(saved, "the save is shown in the conversation");
  assert.equal(saved.undone, false);
  const undo = await harness.host.command("undoMemoryChange", third, { changeId: saved.changeId });
  assert.equal(undo.status, "accepted", JSON.stringify(undo));
  await harness.host.waitFor(
    () => memoryMarkers(third).some((marker) => marker.changeId === saved.changeId && marker.undone),
    15_000,
    "the marker to show the undo",
  );
  assert.equal(await exists(join(memoryRoot, "release-days.md")), false, "the saved memory left the folder");
  assert.match(await readFile(join(memoryRoot, "archive", "release-days.md"), "utf8"), /Tuesdays/u, "archived, not deleted");
  assert.equal(await readFile(join(memoryRoot, "MEMORY.md"), "utf8"), indexBefore, "the index is as before");
  const again = await harness.host.command("undoMemoryChange", third, { changeId: saved.changeId });
  assert.equal(again.status, "failed");
  assert.match(String(again.message), /already undone/u);
});

test("MemoryRecall when=yesterday states the resolved date in the user's time zone (row 2521)", async () => {
  const session = await newSession();
  const beforeCount = mainRequests().length;
  await turn(session, "What did I decide yesterday?", [{ toolCall: { name: "MemoryRecall", arguments: { query: "", when: "yesterday" } } }], "Checked yesterday.");
  const requests = mainRequests().slice(beforeCount);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const expected = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() - 24 * 3600 * 1000));
  assert.ok(requests.some((request) => requestText(request).includes(`Time filter yesterday resolved to ${expected} (${zone}).`)), `the tool result states ${expected} in ${zone}`);
});
