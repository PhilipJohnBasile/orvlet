import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMeetingsService } from "../packages/services/src/meetings/meetingsService.ts";
import { createMeetingsCaptureController } from "../packages/desktop/src/main/meetingsCapture.ts";
import { meetingSummaryMarkdown, meetingTranscript, meetingTranscriptCommandSchema } from "../packages/shared/src/meetings.ts";
import type { IOrvletAgentService } from "../packages/services/src/orvlet-agent/orvletAgent.ts";
import type { VoiceHelperClient } from "../packages/shared/src/node/voice-helper-client.ts";

const target = { workspacePath: "/project", workspaceIdentity: "local:project-a" };
const selection = { providerId: "test", modelId: "model" };
const summary = { summary: "Ship Friday.", decisions: ["Release Friday"], actions: [{ text: "Review tests", owner: "Sam", dueDate: "Thursday" }] };
const segment = () => ({ id: randomUUID(), source: "microphone" as const, offsetSeconds: 5, text: "Sam will review tests Thursday. Ship Friday." });

async function fixture(t: test.TestContext, generate = async (_prompt: string) => JSON.stringify(summary)) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-meetings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls: string[] = [];
  const agent = {
    generateWorkspaceText: async (params: { prompt: string; tools?: unknown }) => {
      assert.equal(params.tools, undefined, "summary requests cannot execute tools");
      calls.push(params.prompt);
      return { text: await generate(params.prompt) };
    },
    cancelWorkspaceText: async () => {},
  } as unknown as Pick<IOrvletAgentService, "generateWorkspaceText" | "cancelWorkspaceText">;
  return { root, calls, service: createMeetingsService({ dataRoot: () => root, agent }), restart: () => createMeetingsService({ dataRoot: () => root, agent }) };
}

test("meeting pages persist privately and are isolated by full workspace identity", async (t) => {
  const f = await fixture(t);
  let page = await f.service.create(target);
  page = await f.service.update({ ...target, id: page.id, revision: page.revision, edit: { title: "Weekly sync", personalNotes: "Private note", context: "Private role" } });
  const part = segment();
  page = await f.service.append({ ...target, id: page.id, segments: [part, part] });
  assert.equal(page.segments.length, 1, "duplicate IDs inside the same delivery are also idempotent");
  const again = await f.service.append({ ...target, id: page.id, segments: [part] });
  assert.equal(again.revision, page.revision, "replayed segments are idempotent");
  assert.deepEqual(await f.restart().get({ ...target, id: page.id }), page);
  assert.deepEqual(await f.service.list({ ...target, workspaceIdentity: "local:project-b" }), []);
  await assert.rejects(f.service.get({ ...target, workspaceIdentity: "local:project-b", id: page.id }));
  await assert.rejects(f.service.create({ ...target, remoteSessionId: "remote-session" }), /local projects/u);
  await assert.rejects(f.service.create({ ...target, workspaceIdentity: "remote:ssh:project" }), /local projects/u);
  await assert.rejects(f.service.get({ ...target, id: "../../private" }));
  const directory = join(f.root, "meetings", (await readdir(join(f.root, "meetings")))[0]!);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(directory, `${page.id}.json`))).mode & 0o777, 0o600);
  const completed = await f.service.summarize({ ...target, id: page.id, selection, operationId: randomUUID() });
  const exported = meetingSummaryMarkdown(completed);
  assert.match(exported, /Ship Friday/u);
  assert.doesNotMatch(exported, /Private note|Private role|Microphone/u);
  assert.match(meetingTranscript(completed), /0:05 Microphone/u);
  const changed = await f.service.update({ ...target, id: completed.id, revision: completed.revision, edit: { personalNotes: "A new decision" } });
  assert.equal(changed.summaryOutdated, true);
});

test("stale edits and late summaries cannot overwrite current notes", async (t) => {
  let release!: (text: string) => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const f = await fixture(t, async () => { entered(); return new Promise<string>((resolve) => { release = resolve; }); });
  const initial = await f.service.create(target);
  const page = await f.service.update({ ...target, id: initial.id, revision: initial.revision, edit: { personalNotes: "Initial note" } });
  const work = f.service.summarize({ ...target, id: page.id, selection, operationId: randomUUID() });
  await ready;
  await f.service.update({ ...target, id: page.id, revision: page.revision, edit: { personalNotes: "Newer note" } });
  release(JSON.stringify(summary));
  await assert.rejects(work, /Notes changed/u);
  await assert.rejects(f.service.update({ ...target, id: page.id, revision: page.revision, edit: { personalNotes: "Stale" } }), /another window/u);
  assert.equal((await f.service.get({ ...target, id: page.id })).personalNotes, "Newer note");
});

test("long meetings include every segment through bounded reduction and malformed output is not saved", async (t) => {
  const f = await fixture(t, async (prompt) => prompt.includes("Return only JSON") ? JSON.stringify(summary) : "Reduced notes.");
  let page = await f.service.create(target);
  page = await f.service.update({ ...target, id: page.id, revision: page.revision, edit: { personalNotes: `${"x".repeat(24000)} LAST_SENTINEL` } });
  await f.service.summarize({ ...target, id: page.id, selection, operationId: randomUUID() });
  assert.ok(f.calls.length >= 5);
  assert.ok(f.calls.some((prompt) => prompt.includes("LAST_SENTINEL")));
  assert.ok(f.calls.every((prompt) => prompt.length < 9000));
  const broken = await fixture(t, async () => "not structured notes");
  let draft = await broken.service.create(target);
  draft = await broken.service.update({ ...target, id: draft.id, revision: 0, edit: { personalNotes: "A decision" } });
  await assert.rejects(broken.service.summarize({ ...target, id: draft.id, selection, operationId: randomUUID() }), /usable meeting summary/u);
  assert.equal((await broken.service.get({ ...target, id: draft.id })).summary, null);
});

test("cancellation rejects late successful output and preserves the transcript", async (t) => {
  let release!: (text: string) => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const f = await fixture(t, async () => { entered(); return new Promise<string>((resolve) => { release = resolve; }); });
  const page = await f.service.create(target);
  await f.service.append({ ...target, id: page.id, segments: [segment()] });
  const operationId = randomUUID();
  const work = f.service.summarize({ ...target, id: page.id, selection, operationId });
  await ready;
  await f.service.cancel({ ...target, operationId });
  release(JSON.stringify(summary));
  await assert.rejects(work, /cancelled/u);
  assert.equal((await f.service.get({ ...target, id: page.id })).segments.length, 1);
});

function captureFixture(transcribe: () => Promise<string> = async () => "Transcript", onStateChange?: () => void) {
  const calls: string[] = [];
  const audio = Buffer.alloc(48); audio.write("RIFF");
  const helper = {
    async request(method: string) {
      calls.push(method);
      if (method === "meetingRead" || method === "meetingStop") return { active: method !== "meetingStop", warning: "", chunks: [{ source: "microphone", offsetSeconds: 0, audio: audio.toString("base64") }] };
      return {};
    },
    async terminate() { calls.push("terminate"); },
  } as unknown as VoiceHelperClient;
  return { calls, controller: createMeetingsCaptureController({ createHelper: async () => ({ helper, testAudioFile: "/fixture.wav" }), transcribe, ...(onStateChange ? { onStateChange } : {}) }) };
}

test("row 2524: the menu-bar switch reads one capture lease and the start/stop command is validated", async () => {
  const states: boolean[] = [];
  let controller!: ReturnType<typeof createMeetingsCaptureController>;
  const f = captureFixture(async () => "Transcript", () => states.push(controller.isActive()));
  controller = f.controller;
  assert.equal(meetingTranscriptCommandSchema.safeParse({ action: "start", includeSystemAudio: true }).success, true);
  assert.equal(meetingTranscriptCommandSchema.safeParse({ action: "start", consent: true }).success, false);
  assert.equal(meetingTranscriptCommandSchema.safeParse({ action: "stop" }).success, true);
  const started = await controller.start(1, { consent: true, includeSystemAudio: true });
  assert.equal(states.at(-1), true, "the menu item becomes Stop once the lease exists");
  await controller.read(1, { ...started, stop: true });
  assert.equal(controller.isActive(), false);
  assert.equal(states.at(-1), false, "the menu item returns to Start when the lease ends");
});

test("capture requires consent, rejects foreign owners and stops hardware before a slow transcription completes", async () => {
  let release!: (text: string) => void;
  let entered!: () => void;
  let count = 0;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const f = captureFixture(async () => { if (++count > 1) return "Final"; entered(); return new Promise<string>((resolve) => { release = resolve; }); });
  await assert.rejects(f.controller.start(1, { consent: false, includeSystemAudio: false }));
  const started = await f.controller.start(1, { consent: true, includeSystemAudio: false });
  await assert.rejects(f.controller.start(2, { consent: true, includeSystemAudio: false }), /already recording/u);
  await assert.rejects(f.controller.read(2, { ...started, stop: true }), /does not own/u);
  assert.equal(f.calls.includes("meetingStop"), false);
  const reading = f.controller.read(1, started);
  await ready;
  const stopping = f.controller.read(1, { ...started, stop: true });
  assert.equal(f.calls.includes("meetingStop"), true, "physical stop does not wait for ASR");
  release("First");
  assert.equal((await reading).segments[0]?.text, "First");
  assert.equal((await stopping).active, false);
  assert.equal(f.controller.isActive(), false);
});

test("transcription failure is visibly incomplete, and a destroyed owner cannot retain the microphone", async () => {
  const f = captureFixture(async () => { throw new Error("No speech model"); });
  const started = await f.controller.start(1, { consent: true, includeSystemAudio: false });
  const result = await f.controller.read(1, started);
  assert.equal(result.active, false);
  assert.match(result.warning, /incomplete/u);
  const second = await f.controller.start(1, { consent: true, includeSystemAudio: false });
  await f.controller.ownerGone(1);
  await assert.rejects(f.controller.read(1, second), /does not own/u);
  assert.ok(f.calls.filter((call) => call === "terminate").length >= 2);
});

test("a window closed during helper startup never starts recording", async () => {
  let ready!: () => void;
  let resolveHelper!: (value: { helper: VoiceHelperClient; testAudioFile: string }) => void;
  const entered = new Promise<void>((resolve) => { ready = resolve; });
  const methods: string[] = [];
  const helper = { request: async (method: string) => { methods.push(method); return {}; }, terminate: async () => { methods.push("terminate"); } } as unknown as VoiceHelperClient;
  const controller = createMeetingsCaptureController({ createHelper: async () => { ready(); return new Promise((resolve) => { resolveHelper = resolve; }); }, transcribe: async () => "" });
  const start = controller.start(12, { consent: true, includeSystemAudio: false });
  await entered;
  await controller.ownerGone(12);
  resolveHelper({ helper, testAudioFile: "/fixture.wav" });
  await assert.rejects(start, /window closed/u);
  assert.deepEqual(methods, ["terminate"]);
});
