// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-context-rewind.test.ts
// (loads the built @orvlet/core and @orvlet/adapters: build them first after changes).
// ContextCheckpoint / ContextRewind (specs/context-rewind-tools.md) end to end through the real
// protocol agent with a fake desktop Host and a scripted model on 127.0.0.1.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { requestText, startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];

before(async () => {
  harness = await startProtocolAgent(() => script.shift() ?? { text: "Done." }, {
    modelProperties: { promptProfile: "full" },
  });
  await writeFile(join(harness.home.workspace, "a.txt"), "EXPLORED-A\n");
  await writeFile(join(harness.home.workspace, "b.txt"), "EXPLORED-B greeting lives here\n");
});

after(async () => {
  await harness.close();
});

async function newSession(): Promise<string> {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  return sessionId;
}

async function turn(sessionId: string, text: string, steps: ModelStep[], answer: string): Promise<Record<string, unknown>[]> {
  const start = harness.model.turnRequests.length;
  script.push(...steps, { text: answer });
  const sent = await harness.host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, answer, 30_000);
  return harness.model.turnRequests.slice(start);
}

type Message = { role: string; content?: unknown; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>; tool_call_id?: string };

function messages(body: Record<string, unknown>): Message[] {
  return body.messages as Message[];
}

function assertPaired(body: Record<string, unknown>): void {
  const calls = messages(body).flatMap((message) => (message.tool_calls ?? []).map((call) => call.id));
  const results = messages(body).filter((message) => message.role === "tool").map((message) => message.tool_call_id);
  assert.deepEqual([...results].sort(), [...calls].sort());
}

test("a rewind replaces the exploration with the report before the next step", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  const requests = await turn(
    sessionId,
    "Find where the greeting lives.",
    [
      { toolCall: { name: "ContextCheckpoint", arguments: { label: "search for the greeting" } } },
      { toolCall: { name: "Read", arguments: { file_path: join(harness.home.workspace, "a.txt") } } },
      { toolCall: { name: "Read", arguments: { file_path: join(harness.home.workspace, "b.txt") } } },
      { toolCall: { name: "ContextRewind", arguments: { checkpoint_id: "ctx_1", report: "REPORT: the greeting lives in b.txt." } } },
    ],
    "The greeting lives in b.txt.",
  );
  const tools = (requests[0]!.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
  assert.ok(tools.includes("ContextCheckpoint") && tools.includes("ContextRewind"));
  const beforeRewind = requestText(requests[3]!);
  assert.match(beforeRewind, /EXPLORED-A/u, "the exploration was in context before the rewind");
  const final = requests.at(-1)!;
  const text = requestText(final);
  assert.match(text, /<context_rewind checkpoint=\\"ctx_1\\" label=\\"search for the greeting\\" removed_messages=\\"4\\">/u);
  assert.match(text, /REPORT: the greeting lives in b\.txt\./u);
  assert.doesNotMatch(text, /EXPLORED-A|EXPLORED-B/u, "the exploration rounds are gone");
  const names = messages(final).flatMap((message) => (message.tool_calls ?? []).map((call) => call.function.name));
  assert.deepEqual(names, ["ContextCheckpoint", "ContextRewind"], "the checkpoint and rewind calls stay");
  assertPaired(final);
  assert.match(text, /Find where the greeting lives\./u, "the user's message stays");
  const readRows = harness.host
    .rows(sessionId)
    .filter((row) => row.kind === "toolCall" && JSON.stringify(row).includes("\"Read\""));
  assert.ok(readRows.length >= 2, "the transcript still shows the reads");

  // The next turn keeps the rewound context (the runtime history was replaced too).
  const next = await turn(sessionId, "Thanks.", [], "You are welcome.");
  assert.doesNotMatch(requestText(next[0]!), /EXPLORED-A/u);
  assert.match(requestText(next[0]!), /REPORT: the greeting lives in b\.txt\./u);
});

test("an unknown checkpoint and a rewind across a user message are refused without changing the context", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  const unknown = await turn(
    sessionId,
    "Try a rewind.",
    [{ toolCall: { name: "ContextRewind", arguments: { checkpoint_id: "ctx_99", report: "nothing" } } }],
    "Could not rewind.",
  );
  assert.match(requestText(unknown.at(-1)!), /Not rewound: There is no context checkpoint ctx_99\./u);

  await turn(
    sessionId,
    "Look at a.txt.",
    [
      { toolCall: { name: "ContextCheckpoint", arguments: { label: "look" } } },
      { toolCall: { name: "Read", arguments: { file_path: join(harness.home.workspace, "a.txt") } } },
    ],
    "Looked.",
  );
  const across = await turn(
    sessionId,
    "Now forget that.",
    [{ toolCall: { name: "ContextRewind", arguments: { checkpoint_id: "ctx_1", report: "REPORT-2" } } }],
    "Kept everything.",
  );
  const text = requestText(across.at(-1)!);
  assert.match(text, /<context_rewind_refused checkpoint=\\"ctx_1\\">/u);
  assert.match(text, /the user wrote after the checkpoint/u);
  assert.match(text, /EXPLORED-A/u, "the context is unchanged");
  assert.match(text, /Now forget that\./u);
  assertPaired(across.at(-1)!);
});
