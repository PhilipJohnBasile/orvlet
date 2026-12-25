// Row 1511 (specs/memory-review-corrections.md): time-aware memory review and corrections through the
// real protocol agent over stdio (the agent the desktop app runs per window), an isolated home and a
// scripted model on 127.0.0.1, across a full agent restart on the same home:
// - a trip saved with exact instants a few seconds ahead is recalled as upcoming, then as past after
//   it ended, without anyone rewriting the file;
// - a preference corrected by the user (memory/revise edit) and one corrected by the model
//   (MemoryRetain supersedes); a codename memory deleted permanently;
// - after the restart: the index and recall follow the current corrections and dates, the review
//   names each memory's source task and correction, the deleted fact cannot be saved again;
// - another project, a temporary chat and memory turned off see none of it; turning memory back on
//   does not bring back what was deleted or replaced.
// Run: pnpm exec tsx --test tests/memory-time-aware-row1511.test.ts (after building core/adapters).
import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { resolveProjectMemoryRoot } from "../apps/orvlet-cli/packages/core/src/memory/project-root.ts";
import { runOrvletProtocolAgent } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { FakeHost, requestText, startScriptedModel, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

const script: ModelStep[] = [];
const isExtraction = (body: Record<string, unknown>) => requestText(body).includes("memory extraction subagent");

test("row 1511: dated memory, corrections and deletion survive a restart and stay inside their scope", { timeout: 300_000 }, async () => {
  const model = await startScriptedModel((body) => (isExtraction(body) ? { text: "Nothing to save." } : (script.shift() ?? { text: "Done." })));
  const home = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full" } });
  const otherProject = join(home.home, "other-project");
  await mkdir(otherProject, { recursive: true });
  const memoryRoot = resolveProjectMemoryRoot({ cliStorageRoot: join(home.home, ".orvlet", "cli"), workspacePath: home.workspace });
  const folderId = basename(dirname(memoryRoot));
  const mainRequests = () => model.turnRequests.filter((body) => !isExtraction(body));
  const evidence: Record<string, unknown> = {};

  let host: FakeHost;
  let agent: Promise<unknown>;
  const start = (memoryEnabled = true) => {
    host = new FakeHost();
    host.runtimePreferences = { nativeSearchEnhancementsEnabled: false, memoryEnabled };
    agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
  };
  const stop = async () => {
    host.input.end();
    await agent.catch(() => undefined);
  };
  const newTask = async (workspace = home.workspace, extra: Record<string, unknown> = {}) => {
    const ack = await host.command("createSession", null, { workspaceId: workspace, config: { mode: "build" }, ...extra });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    return sessionId;
  };
  /** Runs one user turn; returns the text of the model request that followed each scripted step. */
  const turn = async (sessionId: string, text: string, steps: ModelStep[], answer: string): Promise<string[]> => {
    const before = mainRequests().length;
    script.push(...steps, { text: answer });
    const sent = await host.command("sendText", sessionId, { text });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await host.waitForAnswer(sessionId, answer, 60_000);
    return mainRequests().slice(before).map(requestText);
  };
  const call = async (method: string, params: unknown) => (await host.call(method, params)) as { result?: Record<string, unknown>; error?: { message: string } };
  const retain = (args: Record<string, unknown>): ModelStep => ({ toolCall: { name: "MemoryRetain", arguments: { type: "project", ...args } } });
  const recall = (query: string): ModelStep => ({ toolCall: { name: "MemoryRecall", arguments: { query } } });

  try {
    start();
    // 1. Save a trip with exact instants a few seconds ahead, two preferences and a codename.
    const tripStart = new Date(Date.now() + 20_000).toISOString().replace(/\.\d{3}Z$/u, "Z");
    const tripEnd = new Date(Date.now() + 25_000).toISOString().replace(/\.\d{3}Z$/u, "Z");
    const source = await newTask();
    await turn(
      source,
      "Remember my Lisbon trip, my seat and meal preferences and the project codename.",
      [
        retain({ name: "lisbon-trip", description: "Trip to Lisbon for the partner meeting", content: "The partner meeting is at the Alfama office.", eventStart: tripStart, eventEnd: tripEnd }),
        retain({ name: "seat-preference", description: "Seat preference on flights", content: "Prefers aisle seats on flights." }),
        retain({ name: "meal-preference", description: "Meal preference when travelling", content: "Prefers vegetarian meals." }),
        retain({ name: "project-codename", description: "Internal codename of the launch", content: "The launch codename is BLUEHERON-77." }),
      ],
      "Saved everything.",
    );
    const upcoming = await turn(source, "When is the Lisbon trip?", [recall("Lisbon trip partner meeting")], "It is coming up.");
    assert.match(upcoming[1]!, /when=\\"upcoming\\"/u, "recalled as upcoming before it starts");
    evidence.upcomingLabel = /Time: [^\\"]*/u.exec(upcoming[1]!)?.[0];

    // 2. The user corrects the seat preference; the model corrects the meal preference; the user deletes the codename.
    const edited = await call("memory/revise", { folderId, revision: { action: "edit", name: "seat-preference", body: "Prefers window seats on flights." } });
    assert.equal(edited.error, undefined, JSON.stringify(edited.error));
    await turn(
      source,
      "Actually I eat vegan now.",
      [retain({ name: "meal-preference-vegan", description: "Meal preference when travelling (corrected)", content: "Prefers vegan meals.", supersedes: ["meal-preference"] })],
      "Updated.",
    );
    const deleted = await call("memory/revise", { folderId, revision: { action: "delete", names: ["project-codename"] } });
    assert.equal(deleted.error, undefined, JSON.stringify(deleted.error));

    // 3. Wait until the trip has ended, then restart the agent on the same home.
    while (Date.now() < Date.parse(tripEnd) + 2_000) await new Promise((resolve) => setTimeout(resolve, 500));
    await stop();
    start();

    // 4. After the restart: dates, corrections and the deletion hold in every view.
    const afterRestart = await newTask();
    const requests = await turn(
      afterRestart,
      "What do you know about my trip and preferences?",
      [recall("Lisbon trip partner meeting"), recall("seat preference flights"), recall("meal preference travelling"), retain({ name: "launch-codename", description: "Internal codename of the launch", content: "The launch codename is BLUEHERON-77." })],
      "Here is what I know.",
    );
    const index = requests[0]!;
    assert.match(index, /lisbon-trip\.md[^\n]*past: /u, "the index labels the trip past after restart");
    assert.match(requests[1]!, /when=\\"past\\"/u, "recall labels the trip past");
    evidence.pastLabel = /Time: [^\\"]*/u.exec(requests[1]!)?.[0];
    assert.match(requests[2]!, /window seats/u);
    assert.doesNotMatch(requests[2]!, /aisle seats/u, "the corrected preference is gone");
    assert.match(requests[3]!, /vegan meals/u);
    assert.doesNotMatch(requests[3]!, /<recalled_memory name=\\"meal-preference\\"/u, "the replaced preference is not recalled");
    assert.match(requests[4]!, /deleted a memory like this/u, "the deleted fact cannot be saved again");
    for (const text of requests) assert.doesNotMatch(text, /project-codename\.md/u);
    assert.ok(!(await readdir(memoryRoot)).some((name) => name.startsWith("launch-codename")), "nothing was written");

    // 5. The review shows source traces and corrections.
    const review = await call("memory/review", { folderId });
    assert.equal(review.error, undefined, JSON.stringify(review.error));
    const memories = review.result!.memories as Array<Record<string, unknown>>;
    const byName = (name: string) => memories.find((memory) => memory.name === name);
    assert.equal(byName("lisbon-trip")?.originTaskId, source, "the trip names the task it came from");
    assert.equal((byName("lisbon-trip")?.event as { state: string } | undefined)?.state, "past");
    assert.equal(byName("seat-preference")?.editedByUser, true);
    assert.deepEqual(byName("meal-preference-vegan")?.supersedes, ["meal-preference"]);
    assert.equal(byName("project-codename"), undefined);
    assert.ok((review.result!.replaced as Array<{ name: string }>).some((memory) => memory.name === "meal-preference"));
    evidence.review = memories.map((memory) => ({ name: memory.name, originTaskId: memory.originTaskId, event: memory.event, editedByUser: memory.editedByUser, supersedes: memory.supersedes }));

    // 6. Another project, a temporary chat and memory off see nothing.
    const leakCheck = (text: string, where: string) => {
      // Memory content only: "Lisbon" is also in the recall query the model itself sends.
      for (const phrase of ["Alfama", "window seats", "vegan meals", "BLUEHERON"]) assert.doesNotMatch(text, new RegExp(phrase, "u"), `${where}: ${phrase}`);
    };
    const other = await newTask(otherProject);
    for (const text of await turn(other, "Recall the trip.", [recall("Lisbon trip partner meeting")], "Nothing here.")) leakCheck(text, "other project");
    const temporary = await newTask(home.workspace, { temporary: true });
    const temporaryRequests = await turn(temporary, "Recall the trip.", [recall("Lisbon trip partner meeting")], "Temporary answer.");
    for (const text of temporaryRequests) leakCheck(text, "temporary chat");
    // No memory reaches a temporary chat: no index, no recalled block (the tool reports memory off or is not offered).
    assert.doesNotMatch(temporaryRequests[1]!, /<recalled_memory |# Project memory/u);
    evidence.temporaryRecallTail = temporaryRequests[1]!.slice(-400);
    await stop();
    start(false);
    const off = await newTask();
    const offRequests = await turn(off, "Recall the trip.", [recall("Lisbon trip partner meeting")], "Memory is off.");
    for (const text of offRequests) leakCheck(text, "memory off");
    assert.doesNotMatch(offRequests[1]!, /<recalled_memory |# Project memory/u);
    evidence.offRecallTail = offRequests[1]!.slice(-400);

    // 7. Turning memory back on restores use, not what was deleted or replaced.
    await stop();
    start(true);
    const again = await newTask();
    const againRequests = await turn(again, "Recall the codename and meals.", [recall("launch codename BLUEHERON"), recall("meal preference travelling")], "Back on.");
    assert.doesNotMatch(againRequests[1]!, /BLUEHERON-77/u, "the deleted codename stays deleted (the query itself names BLUEHERON)");
    assert.match(againRequests[2]!, /vegan meals/u);
    assert.doesNotMatch(againRequests[2]!, /Prefers vegetarian meals/u, "the replaced preference stays replaced (the system prompt has its own vegetarian example)");
    console.log(JSON.stringify(evidence, null, 2));
  } finally {
    await stop().catch(() => undefined);
    await model.close();
    await home.cleanup();
  }
});
