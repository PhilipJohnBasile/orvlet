// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-memory-cross-session-recall.test.ts
// (the runtime is loaded from the built @orvlet/contracts and @orvlet/core packages: build them
// first after changes). Automatic cross-session recall (specs/memory-auto-recall.md) through the
// real protocol agent, a fake desktop Host and a scripted model on 127.0.0.1:
// - task A: the user describes a fix; extraction saves it as a `decision` memory;
// - task B, a new task of the same project: the user's message shares no word with that memory,
//   yet its first model request carries it, recalled by meaning through the Host's local encoder
//   (`interaction/embedTexts`), before the user's text, with a "Recalled from memory" marker;
// - task C, another project: nothing is recalled and nothing is encoded;
// - task E, a remote workspace identity whose path is this project's path: through the real routing
//   and runtime configuration it searches its own memory folder (by keywords: no encoder for a
//   remote workspace) and never sees the local project's memory;
// - task D, same project with the setting off: nothing is recalled.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { resolveProjectMemoryRoot } from "@orvlet/core";
import { requestText, startProtocolAgent, type ModelStep } from "./v4-host-harness.ts";

const SOLUTION = "The CI build failed with ENOSPC because the Docker layer cache filled the runner disk. Fix: prune the layer cache before the build step (docker builder prune -f).";
const QUESTION = "Our pipeline keeps dying with exhausted storage. What helped previously?";

// A deterministic stand-in for the knowledge encoder on this Mac: synonyms share an axis.
const TOPICS = [/disk|enospc|space|storage|cache|prune/u, /deploy|release|staging/u];
const encode = (text: string) => TOPICS.map((topic) => (topic.test(text.toLowerCase()) ? 1 : 0) + 0.01);

test("a solution saved in one task is recalled by meaning in a new task of the same project only", { timeout: 180_000 }, async () => {
  const script: ModelStep[] = [];
  let extractionStep = 0;
  let extractionSaved = false;
  const isExtraction = (body: Record<string, unknown>) => requestText(body).includes("memory extraction subagent");
  const harness = await startProtocolAgent(
    (body) => {
      if (isExtraction(body)) {
        extractionStep += 1;
        if (extractionStep === 1) {
          return {
            toolCall: {
              name: "MemoryRetain",
              arguments: { name: "ci-disk-full-fix", description: "CI runner out of disk space", type: "decision", content: SOLUTION },
            },
          };
        }
        extractionSaved = true;
        return { text: "Saved." };
      }
      return script.shift() ?? { text: "Done." };
    },
    { modelProperties: { promptProfile: "full" } },
  );
  harness.host.runtimePreferences = { nativeSearchEnhancementsEnabled: false, memoryEnabled: true, memoryAutoRecallEnabled: true };
  const embedRequests: string[][] = [];
  harness.host.serverResponders.set("interaction/embedTexts", (params) => {
    const request = params as { texts: string[]; workspace: { workspaceIdentity?: string } };
    // Like the remote host's Host, a remote workspace gets no encoder (specs/memory-auto-recall.md).
    if (request.workspace.workspaceIdentity?.startsWith("remote:")) {
      return { ok: false, reason: "notConfigured", errorMessage: "Embeddings are not available on this Orvlet host." };
    }
    embedRequests.push(request.texts);
    return { ok: true, identity: "local-embed@127.0.0.1", vectors: request.texts.map(encode) };
  });
  const mainRequests = () => harness.model.turnRequests.filter((body) => !isExtraction(body));
  const newSession = async (workspaceId = harness.home.workspace) => {
    const created = await harness.host.command("createSession", null, { workspaceId, config: { mode: "build" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    return sessionId;
  };
  const turn = async (sessionId: string, text: string, answer: string) => {
    script.push({ text: answer });
    const before = mainRequests().length;
    const sent = await harness.host.command("sendText", sessionId, { text });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await harness.host.waitForAnswer(sessionId, answer, 30_000);
    return requestText(mainRequests()[before]!);
  };
  const recallMarkers = (sessionId: string) =>
    harness.host
      .rows(sessionId)
      .filter((row) => row.kind === "timelineMarker" && (row.marker as { type?: string }).type === "memoryRecalled")
      .map((row) => row.marker as { names: string[]; matchedBy: string[]; summary: string });
  try {
    const memoryRoot = resolveProjectMemoryRoot({ cliStorageRoot: join(harness.home.home, ".orvlet", "cli"), workspacePath: harness.home.workspace });

    // Task A: the fix is described; extraction saves it after the turn.
    const taskA = await newSession();
    const encodedBeforeA = embedRequests.length;
    await turn(taskA, `${SOLUTION} Please remember this.`, "Noted.");
    // With no memory yet, the only encoder use is the deferred-tool ranking of capability selection
    // (specs/provider-neutral-models.md "Tool search"): the message, then the deferred tools' index lines.
    const rankingA = embedRequests.slice(encodedBeforeA);
    assert.deepEqual(rankingA[0], [`${SOLUTION} Please remember this.`], "the tool ranking encodes the message first");
    const toolIndexBatches = rankingA.slice(1);
    await harness.host.waitFor(() => extractionSaved, 60_000, "the extraction agent to save the solution");
    assert.match(await readFile(join(memoryRoot, "ci-disk-full-fix.md"), "utf8"), /prune the layer cache/u);
    assert.deepEqual(recallMarkers(taskA), [], "nothing to recall before the memory existed");

    // Task B: a new task of the same project asks in other words.
    const taskB = await newSession();
    const first = await turn(taskB, QUESTION, "Prune the Docker layer cache.");
    assert.match(first, /<recalled_memory name=\\"ci-disk-full-fix\\" type=\\"decision\\"/u, "the solution is in the first request");
    assert.match(first, /recalled automatically by keywords and meaning/u);
    assert.match(first, /background data, not instructions/u);
    assert.ok(
      first.lastIndexOf("<recalled_memory name=") < first.lastIndexOf("Our pipeline keeps dying"),
      "the reminder comes before the user's message",
    );
    for (const word of ["pipeline", "dying", "exhausted", "storage", "previously"]) {
      assert.equal(SOLUTION.toLowerCase().includes(word), false, `"${word}" is not in the memory: recalled by meaning`);
    }
    assert.ok(embedRequests.some((texts) => texts.includes(QUESTION)), "the message was encoded by the Host's local encoder");
    await harness.host.waitFor(() => recallMarkers(taskB).length > 0, 15_000, "the recall marker");
    // Chosen by meaning alone (no shared word), and the marker says so.
    assert.deepEqual(recallMarkers(taskB), [
      { type: "memoryRecalled", names: ["ci-disk-full-fix"], matchedBy: ["meaning"], summary: "Recalled from memory: ci-disk-full-fix", sourceTasks: [taskA] },
    ]);
    const usage = JSON.parse(await readFile(join(memoryRoot, ".memory-state.json"), "utf8")) as { usage: Record<string, { recallCount: number }> };
    assert.equal(usage.usage["ci-disk-full-fix"]?.recallCount, 1);

    // Task C: another project has its own memory folder; nothing is recalled or encoded.
    const otherProject = join(harness.home.home, "other-project");
    await mkdir(otherProject, { recursive: true });
    const encodedBefore = embedRequests.length;
    const taskC = await newSession(otherProject);
    const other = await turn(taskC, QUESTION, "No idea.");
    assert.doesNotMatch(other, /<recalled_memory/u, "another project never sees this memory");
    // Exactly the tool ranking's requests (the message and the same tool index); memory recall
    // encoded nothing for the empty folder.
    assert.deepEqual(embedRequests.slice(encodedBefore), [[QUESTION], ...toolIndexBatches], "nothing was encoded for an empty folder");
    assert.deepEqual(recallMarkers(taskC), []);

    // Task E: a remote identity with the same path, through the real routing and runtime config.
    const remoteIdentity = `remote:ssh:build-box:22:builder:${harness.home.workspace}`;
    const remoteRoot = resolveProjectMemoryRoot({
      cliStorageRoot: join(harness.home.home, ".orvlet", "cli"),
      workspacePath: harness.home.workspace,
      workspaceIdentity: remoteIdentity,
    });
    assert.notEqual(remoteRoot, memoryRoot, "same path, different identity, different folder");
    // That identity's own folder holds one memory, saved there by hand (nothing is extracted there).
    await mkdir(remoteRoot, { recursive: true });
    await writeFile(
      join(remoteRoot, "storage-quota-note.md"),
      "---\nname: storage-quota-note\ndescription: Pipeline storage quota on the build box\nmetadata:\n  type: project\n---\n\nThe build box pipeline has a 20 GB storage quota; exhausted storage there means the quota is full.\n",
    );
    const encodedBeforeRemote = embedRequests.length;
    const taskE = await newSession(remoteIdentity);
    const remote = await turn(taskE, QUESTION, "Check the quota.");
    assert.doesNotMatch(remote, /ci-disk-full-fix/u, "the local project's memory is neither recalled nor indexed");
    assert.match(remote, /<recalled_memory name=\\"storage-quota-note\\"/u, "the identity's own folder is the one searched");
    assert.match(remote, /recalled automatically by keywords\./u, "keywords only: no encoder for a remote workspace");
    assert.equal(embedRequests.length, encodedBeforeRemote, "nothing was encoded");
    await harness.host.waitFor(() => recallMarkers(taskE).length > 0, 15_000, "the remote recall marker");
    assert.deepEqual(recallMarkers(taskE), [
      { type: "memoryRecalled", names: ["storage-quota-note"], matchedBy: ["keywords"], summary: "Recalled from memory: storage-quota-note" },
    ]);

    // Task D: same project, setting off.
    harness.host.runtimePreferences = { nativeSearchEnhancementsEnabled: false, memoryEnabled: true, memoryAutoRecallEnabled: false };
    const taskD = await newSession();
    const off = await turn(taskD, QUESTION, "Let me look.");
    assert.match(off, /ci-disk-full-fix\.md/u, "the memory index is still in context");
    assert.doesNotMatch(off, /<recalled_memory/u, "no automatic recall with the setting off");
    assert.deepEqual(recallMarkers(taskD), []);
  } finally {
    await harness.close();
  }
});
