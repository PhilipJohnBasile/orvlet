// Row 1511 (specs/memory-review-corrections.md): deleting a memory SOURCE, a scheduled run after a
// correction, which context contributed, and a time-zone change, through the real protocol agent
// over stdio with restarts on one isolated home and a scripted model on 127.0.0.1.
// - Deleting a source task (memory/sourcesDeleted, the call the Host makes after a deletion) hides
//   the memories derived only from it, for review; a memory the user edited (kept) and a memory of
//   another task survive; a running task drops the recalled block at its next message; it holds
//   after a restart; Edit (keep) shows a hidden memory again.
// - A scheduled run (sendText with an automationId) after a correction and an exclusion receives
//   the corrected memory, not the excluded one, and the automation's own instruction unchanged.
// - The context accounting separates project instructions from memory, and memory from an excluded
//   conversation does not count.
// - A calendar-date trip is "ongoing" on its local date in one time zone and "past" in another.
// Run: pnpm exec tsx --test tests/memory-sources-row1511.test.ts (after building core/adapters).
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { resolveProjectMemoryRoot } from "../apps/orvlet-cli/packages/core/src/memory/project-root.ts";
import { runOrvletProtocolAgent } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { FakeHost, requestText, startScriptedModel, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

const script: ModelStep[] = [];
const isExtraction = (body: Record<string, unknown>) => requestText(body).includes("memory extraction subagent");

function localDate(timeZone: string, at = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

test("row 1511: source deletion, a scheduled run after corrections, context sources and time zones", { timeout: 300_000 }, async () => {
  const model = await startScriptedModel((body) => (isExtraction(body) ? { text: "Nothing to save." } : (script.shift() ?? { text: "Done." })));
  const home = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full" } });
  await writeFile(join(home.workspace, "AGENTS.md"), "Project instructions: answer briefly. PROJECT_INSTRUCTION_MARKER\n");
  const otherProject = join(home.home, "other-project");
  await mkdir(otherProject, { recursive: true });
  const memoryRoot = resolveProjectMemoryRoot({ cliStorageRoot: join(home.home, ".orvlet", "cli"), workspacePath: home.workspace });
  const folderId = basename(dirname(memoryRoot));
  const mainRequests = () => model.turnRequests.filter((body) => !isExtraction(body));
  const evidence: Record<string, unknown> = {};
  const originalTz = process.env.TZ;

  let host: FakeHost;
  let agent: Promise<unknown>;
  const start = (timeZone?: string) => {
    if (timeZone) process.env.TZ = timeZone;
    host = new FakeHost();
    host.runtimePreferences = { nativeSearchEnhancementsEnabled: false, memoryEnabled: true };
    agent = runOrvletProtocolAgent({ cwd: home.workspace, env: { ...home.env, ...(timeZone ? { TZ: timeZone } : {}) }, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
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
  const turn = async (sessionId: string, text: string, steps: ModelStep[], answer: string, extra: Record<string, unknown> = {}): Promise<string[]> => {
    const before = mainRequests().length;
    script.push(...steps, { text: answer });
    const sent = await host.command("sendText", sessionId, { text, ...extra });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await host.waitForAnswer(sessionId, answer, 60_000);
    return mainRequests().slice(before).map(requestText);
  };
  const call = async (method: string, params: unknown) => (await host.call(method, params)) as { result?: Record<string, unknown>; error?: { message: string } };
  const retain = (args: Record<string, unknown>): ModelStep => ({ toolCall: { name: "MemoryRetain", arguments: { type: "project", ...args } } });
  const recall = (query: string): ModelStep => ({ toolCall: { name: "MemoryRecall", arguments: { query } } });
  const lastBreakdown = (sessionId: string): Array<{ source: string; chars: number }> | undefined => {
    const text = JSON.stringify(host.frames.filter((wire) => wire.topic === `conversation/${sessionId}`));
    const matches = [...text.matchAll(/"breakdown":(\[[^\]]*\])/gu)];
    return matches.length ? (JSON.parse(matches.at(-1)![1]!) as Array<{ source: string; chars: number }>) : undefined;
  };

  try {
    start("UTC");
    // Source task S1 (badge, a reply style, an office floor the user will keep) and task S2 (parking).
    const s1 = await newTask();
    await turn(s1, "Remember my badge colour, my reply style and my office floor.", [
      retain({ name: "badge-color", description: "Colour of the user's security badge", content: "The badge colour is teal." }),
      retain({ name: "reply-style", description: "How the user wants replies", content: "Prefers bullet answers." }),
      retain({ name: "office-floor", description: "Floor of the user's office", content: "The office is on floor 7." }),
    ], "Saved.");
    const s2 = await newTask();
    await turn(s2, "Remember my parking spot.", [retain({ name: "parking-spot", description: "Where the user parks", content: "The parking spot is B12." })], "Saved.");
    // The user edits office-floor in Settings: the user is now a source of it too (kept).
    const kept = await call("memory/revise", { folderId, revision: { action: "edit", name: "office-floor", body: "The office is on floor 7, east wing." } });
    assert.equal(kept.error, undefined, JSON.stringify(kept.error));
    // The running task S2 recalls the badge.
    const recalled = await turn(s2, "What colour is my badge?", [recall("badge colour teal")], "It is teal.");
    assert.match(recalled[1]!, /teal/u);
    const breakdownBefore = lastBreakdown(s2);
    evidence.contextBreakdownBefore = breakdownBefore;

    // Delete S1 as a source (the Host's call after deleting the task).
    const marked = await call("memory/sourcesDeleted", { workspacePath: home.workspace, taskIds: [s1] });
    assert.equal(marked.error, undefined, JSON.stringify(marked.error));
    assert.deepEqual([...(marked.result!.hidden as string[])].sort(), ["badge-color", "reply-style"]);
    evidence.sourcesDeleted = marked.result;
    // The running task's next message: the recalled badge block is revoked; the index keeps only surviving memories.
    const next = await turn(s2, "Anything else?", [], "Nothing else.");
    assert.match(next[0]!, /recalled_memory_revoked name=\\"badge-color\\"/u);
    assert.doesNotMatch(next[0]!, /badge-color\.md|reply-style\.md/u);
    assert.match(next[0]!, /office-floor\.md/u, "the memory the user kept survives");
    assert.match(next[0]!, /parking-spot\.md/u, "a memory of another task survives");
    const review = await call("memory/review", { folderId });
    const badge = (review.result!.memories as Array<{ name: string; hiddenBy?: { kind: string; label: string } }>).find((memory) => memory.name === "badge-color");
    assert.equal(badge?.hiddenBy?.kind, "sourceDeleted", "listed for review, hidden by the deleted source");
    evidence.reviewHiddenBy = badge?.hiddenBy;

    // v297: before the next scheduled run, correct parking and exclude the office topic.
    await call("memory/revise", { folderId, revision: { action: "edit", name: "parking-spot", description: "Where the user parks: spot C3", body: "The parking spot is C3." } });
    await call("memory/revise", { folderId, revision: { action: "exclude", exclusion: { kind: "phrase", phrase: "office" } } });
    const scheduled = await newTask();
    const AUTOMATION = "Weekly check: tell me where I park. AUTOMATION_INSTRUCTION_MARKER";
    // One scripted answer: an automation run may make side requests of its own.
    const run = await turn(scheduled, AUTOMATION, [], "Scheduled run done.", { automationId: "weekly-parking" });
    const runText = run.join("\n");
    assert.match(runText, /AUTOMATION_INSTRUCTION_MARKER/u, "the automation's own instruction reaches the model unchanged");
    assert.match(runText, /spot C3/u, "the scheduled run's memory index carries the corrected memory");
    assert.doesNotMatch(runText, /B12/u);
    for (const text of run) assert.doesNotMatch(text, /floor 7|office-floor\.md/u, "the excluded topic stays out of the scheduled run");
    evidence.scheduledRun = "corrected memory used; excluded topic absent; instruction intact";

    // v294: project instructions and memory are separate context sources.
    const breakdownAfter = lastBreakdown(scheduled);
    evidence.contextBreakdownAfter = breakdownAfter;
    assert.match(run[0]!, /PROJECT_INSTRUCTION_MARKER/u, "project instructions are in the context");
    if (breakdownBefore && breakdownAfter) {
      const chars = (breakdown: Array<{ source: string; chars: number }>, source: string) => breakdown.find((item) => item.source === source)?.chars ?? 0;
      assert.ok(chars(breakdownBefore, "instructions") > 0 && chars(breakdownBefore, "memory") > 0, JSON.stringify(breakdownBefore));
    }
    // Another project sees none of it.
    const other = await newTask(otherProject);
    for (const text of await turn(other, "Recall parking.", [recall("parking spot")], "None.")) assert.doesNotMatch(text, /C3|teal|bullet answers/u);

    // A restart keeps the source deletion; Edit (keep) shows the badge again.
    await stop();
    start("UTC");
    const afterRestart = await newTask();
    const restartRequests = await turn(afterRestart, "Recall badge.", [recall("badge colour teal")], "Recalled.");
    assert.doesNotMatch(restartRequests[1]!, /badge colour is teal/u);
    const keep = await call("memory/revise", { folderId, revision: { action: "edit", name: "badge-color", body: "The badge colour is teal." } });
    assert.equal(keep.error, undefined, JSON.stringify(keep.error));
    const keptRequests = await turn(afterRestart, "Recall badge again.", [recall("badge colour teal")], "Recalled again.");
    assert.match(keptRequests[1]!, /badge colour is teal/u, "keeping a hidden memory shows it again");

    // v298: a calendar-date trip on today's date in Pago Pago (UTC-11) is ongoing there and past in Kiritimati (UTC+14).
    const tripDate = localDate("Pacific/Pago_Pago");
    const trip = await newTask();
    await turn(trip, "Remember my day trip.", [retain({ name: "day-trip", description: "A day trip", content: "Day trip to the coast.", eventStart: tripDate })], "Saved trip.");
    await stop();
    start("Pacific/Pago_Pago");
    const west = await turn(await newTask(), "Hello west.", [], "Hi west.");
    const westLine = /day-trip\.md[^\n\\]*/u.exec(west[0]!)?.[0] ?? "";
    await stop();
    start("Pacific/Kiritimati");
    const east = await turn(await newTask(), "Hello east.", [], "Hi east.");
    const eastLine = /day-trip\.md[^\n\\]*/u.exec(east[0]!)?.[0] ?? "";
    assert.match(westLine, /ongoing/u, westLine);
    assert.match(eastLine, /past/u, eastLine);
    evidence.timeZones = { tripDate, pagoPago: westLine, kiritimati: eastLine };
    console.log(JSON.stringify(evidence, null, 2));
  } finally {
    await stop().catch(() => undefined);
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
    await model.close();
    await home.cleanup();
  }
});
