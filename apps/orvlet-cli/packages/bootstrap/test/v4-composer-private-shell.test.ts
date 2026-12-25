// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-composer-private-shell.test.ts
// (the runtime is loaded from the built @orvlet/core package: build it first after changes).
// Private shell messages (specs/composer-context-references.md, "Private shell messages") through the
// real protocol agent: a fake desktop Host, a scripted model on 127.0.0.1 and an isolated home. A
// message that is only `!!command` asks for approval, runs, and shows its output to the user; no
// model request carries the command or its output, neither the next turn nor a conversation forked
// (hydrated again from storage) afterwards. A `!command` output still reaches the model.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { startProtocolAgent, requestText, type ProtocolAgentHarness } from "./v4-host-harness.ts";

function token(body: Record<string, unknown>): string {
  const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
  const user = messages.filter((message) => message.role === "user").at(-1);
  const content = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content ?? "");
  return /\[\[(\w+)\]\]/u.exec(content)?.[1] ?? "unknown";
}

let harness: ProtocolAgentHarness;
const answered = new Set<unknown>();

before(async () => {
  harness = await startProtocolAgent((body) => ({ text: `Answer ${token(body)}` }));
  // Approvals stay pending until the test answers them.
  harness.host.heldServerRequestMethods.add("interaction/requestPermission");
});

after(async () => {
  await harness.close();
});

async function approveBash(): Promise<void> {
  const pending = () =>
    harness.host.serverRequests.find(
      (message) =>
        message.method === "interaction/requestPermission" &&
        !answered.has(message.id) &&
        (message.params as { toolName?: string } | undefined)?.toolName === "Bash",
    );
  await harness.host.waitFor(() => pending() !== undefined, 30_000, "the Bash approval");
  const request = pending()!;
  answered.add(request.id);
  harness.host.input.write(`${JSON.stringify({ id: request.id, result: { decision: "allow" } })}\n`);
}

async function runShell(sessionId: string, text: string, marker: string): Promise<void> {
  const sent = await harness.host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await approveBash();
  await harness.host.waitFor(
    () =>
      JSON.stringify(harness.host.rows(sessionId)).includes(marker) &&
      harness.host.control(sessionId)?.phase !== "running",
    30_000,
    `the output ${marker}`,
  );
}

test("!!command output is shown to the user and never reaches a model", { timeout: 90_000 }, async () => {
  const created = await harness.host.command("createSession", null, {
    workspaceId: harness.home.workspace,
    config: { mode: "build" },
  });
  assert.equal(created.status, "accepted", JSON.stringify(created));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);

  await runShell(sessionId, "!!printf 'PRIVATE%s' OUTPUT > private.txt && cat private.txt", "PRIVATEOUTPUT");
  assert.equal(harness.model.requests.length, 0, "no model request, not even for a title");
  const rows = harness.host.rows(sessionId);
  assert.ok(
    rows.some((row) => row.kind === "userInput" && row.text === "!!printf 'PRIVATE%s' OUTPUT > private.txt && cat private.txt"),
    "the user's bubble shows the command",
  );
  assert.ok(
    rows.some((row) => row.kind === "toolCall" && JSON.stringify(row).includes("PRIVATEOUTPUT")),
    "the Bash row shows the output",
  );
  // The projection marks the private row, so renderer paths that build model requests or share the
  // task (next-prompt suggestion, export, /collab) can leave the turn out.
  const privateRow = rows.find((row) => row.kind === "userInput" && String(row.text).startsWith("!!"));
  assert.equal((privateRow as { privateShell?: boolean } | undefined)?.privateShell, true);
  // Its Bash row is marked itself, so a window starting inside the turn cannot leak the command.
  const privateBash = rows.find((row) => row.kind === "toolCall" && JSON.stringify(row).includes("PRIVATEOUTPUT"));
  assert.equal((privateBash as { privateShell?: boolean } | undefined)?.privateShell, true);

  await runShell(sessionId, "!printf 'SHARED%s' OUTPUT > shared.txt && cat shared.txt", "SHAREDOUTPUT");
  assert.equal(harness.model.turnRequests.length, 0);
  const sharedRow = harness.host
    .rows(sessionId)
    .find((row) => row.kind === "userInput" && String(row.text).startsWith("!printf 'SHARED"));
  assert.equal((sharedRow as { privateShell?: boolean } | undefined)?.privateShell, undefined, "a ! row is not private");
  const sharedBash = harness.host
    .rows(sessionId)
    .find((row) => row.kind === "toolCall" && JSON.stringify(row).includes("SHAREDOUTPUT"));
  assert.equal((sharedBash as { privateShell?: boolean } | undefined)?.privateShell, undefined, "nor is its Bash row");

  const ask = await harness.host.command("sendText", sessionId, { text: "Question [[NEXT]]" });
  assert.equal(ask.status, "accepted", JSON.stringify(ask));
  await harness.host.waitForAnswer(sessionId, "Answer NEXT");
  const next = requestText(harness.model.turnRequests.at(-1)!);
  assert.match(next, /SHAREDOUTPUT/u, "a !command output is context for the next message");
  assert.doesNotMatch(next, /PRIVATE/u, "neither the !! command nor its output");

  // A fork is hydrated again from storage: the private message and output stay out of it.
  const answer = harness.host.rows(sessionId).find((row) => row.kind === "assistantText" && row.text === "Answer NEXT")!;
  const fork = await harness.host.command(
    "forkAssistant",
    sessionId,
    { target: { rowId: answer.rowId, entityId: answer.entityId } },
    harness.host.casBase(sessionId),
  );
  assert.equal(fork.status, "accepted", JSON.stringify(fork));
  const forked = (fork.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(forked);
  const forkAsk = await harness.host.command("sendText", forked, { text: "Question [[FORKED]]" });
  assert.equal(forkAsk.status, "accepted", JSON.stringify(forkAsk));
  await harness.host.waitForAnswer(forked, "Answer FORKED");
  const forkedRequest = requestText(harness.model.turnRequests.at(-1)!);
  assert.match(forkedRequest, /NEXT/u);
  assert.match(forkedRequest, /SHAREDOUTPUT/u);
  assert.doesNotMatch(forkedRequest, /PRIVATE/u);

  // No request of any kind (turns, titles, side requests) ever carried the private text.
  assert.equal(
    harness.model.requests.some((body) => JSON.stringify(body).includes("PRIVATE")),
    false,
  );
});

function sessionTitle(host: ProtocolAgentHarness["host"], sessionId: string): string | undefined {
  let title: string | undefined;
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as { meta?: { title?: string } } | undefined;
    if (payload.kind === "snapshot" && snapshot?.meta?.title !== undefined) title = snapshot.meta.title;
    for (const delta of (payload.deltas ?? []) as Array<{ op?: string; patch?: { meta?: { title?: string } } }>) {
      if (delta.op === "state.updated" && delta.patch?.meta?.title !== undefined) title = delta.patch.meta.title;
    }
  }
  return title;
}

test("hooks, another task's session reads and the title never carry a private command", { timeout: 120_000 }, async () => {
  const script: Array<{ text: string } | { toolCall: { name: string; arguments: Record<string, unknown> } }> = [];
  let hookLog = "";
  const local = await startProtocolAgent((body) => script.shift() ?? { text: `Answer ${token(body)}` }, {
    modelProperties: { promptProfile: "full" },
    prepareHome: async (home) => {
      hookLog = join(home.home, "hook.log");
      await mkdir(join(home.home, ".orvlet", "cli"), { recursive: true });
      await writeFile(
        join(home.home, ".orvlet", "cli", "config.json"),
        JSON.stringify({
          hooks: {
            enabled: true,
            events: {
              UserPromptSubmit: [
                {
                  hooks: [
                    {
                      type: "command",
                      command: `cat >> '${hookLog}'; printf '%s' '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"HOOKCTX"}}'`,
                    },
                  ],
                },
              ],
            },
          },
        }),
      );
    },
  });
  local.host.heldServerRequestMethods.add("interaction/requestPermission");
  const approve = async () => {
    const pending = () =>
      local.host.serverRequests.find(
        (message) => message.method === "interaction/requestPermission" && !answered.has(message.id),
      );
    await local.host.waitFor(() => pending() !== undefined, 30_000, "an approval");
    const request = pending()!;
    answered.add(request.id);
    local.host.input.write(`${JSON.stringify({ id: request.id, result: { decision: "allow" } })}\n`);
  };
  const open = async () => {
    const created = await local.host.command("createSession", null, { workspaceId: local.home.workspace, config: { mode: "build" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const id = (created.result as { sessionId: string }).sessionId;
    await local.host.subscribe(id);
    return id;
  };
  try {
    const privateTask = await open();
    const sent = await local.host.command("sendText", privateTask, { text: "!!printf 'PRIVATE%s' HOOKED > p.txt && cat p.txt" });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await approve();
    await local.host.waitFor(
      () => JSON.stringify(local.host.rows(privateTask)).includes("PRIVATEHOOKED") && local.host.control(privateTask)?.phase !== "running",
      30_000,
      "the private output",
    );
    const ask = await local.host.command("sendText", privateTask, { text: "Question [[NEXT]]" });
    assert.equal(ask.status, "accepted", JSON.stringify(ask));
    await local.host.waitForAnswer(privateTask, "Answer NEXT");
    // The hook ran for the real prompt only, and its context reached the model for that prompt.
    const logged = await readFile(hookLog, "utf8");
    assert.match(logged, /Question \[\[NEXT\]\]/u);
    assert.doesNotMatch(logged, /PRIVATE/u, "UserPromptSubmit does not run for a private command");
    assert.match(requestText(local.model.turnRequests.at(-1)!), /HOOKCTX/u);
    assert.equal(sessionTitle(local.host, privateTask), "Shell command");

    // Another task reads the private task through ReadSessionContext and a task:// reference.
    const reader = await open();
    script.push(
      { toolCall: { name: "ReadSessionContext", arguments: { sessionId: privateTask, query: "what happened", strategy: "handoff" } } },
      { toolCall: { name: "Read", arguments: { file_path: `task://${privateTask}` } } },
      { text: "Answer READ" },
    );
    const before = local.model.turnRequests.length;
    const readAsk = await local.host.command("sendText", reader, { text: "Question [[READ]]" });
    assert.equal(readAsk.status, "accepted", JSON.stringify(readAsk));
    await local.host.waitForAnswer(reader, "Answer READ", 60_000);
    const readRequests = local.model.turnRequests.slice(before).map(requestText).join("\n");
    assert.match(readRequests, /Answer NEXT/u, "both reads returned the task's transcript");
    assert.doesNotMatch(readRequests, /PRIVATE/u);
    assert.equal(
      local.model.requests.some((body) => JSON.stringify(body).includes("PRIVATE")),
      false,
      "no request of any kind carried the private command or its output",
    );
  } finally {
    await local.close();
  }
});
