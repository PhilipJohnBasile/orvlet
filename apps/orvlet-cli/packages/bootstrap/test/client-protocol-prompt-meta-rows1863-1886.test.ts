// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/client-protocol-prompt-meta-rows1863-1886.test.ts
// specs/client-protocol-extensions.md: verbatim prompts (row 1863) and the caller's trace context
// (row 1886) on `session/prompt`, against the real ACP server and runtime with a scripted model.
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";
import { code, newSession, startAgent } from "./client-protocol-helpers.ts";
import { parsePromptMeta, parseTraceparent, verbatimPromptInput } from "../src/acp/client-protocol/prompt-meta.ts";

let model: FakeModel;
let home: AcpHome;
let hookLog: string;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  hookLog = join(home.home, "hooks.log");
  await mkdir(join(home.home, ".orvlet", "cli"), { recursive: true });
  const record = (name: string) => ({ hooks: [{ type: "command", command: `cat >> '${hookLog}'; echo >> '${hookLog}'` }], matcher: name });
  await writeFile(
    join(home.home, ".orvlet", "cli", "config.json"),
    JSON.stringify({
      hooks: {
        enabled: true,
        events: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: `cat >> '${hookLog}'; echo >> '${hookLog}'` }] }],
          PreToolUse: [record("Read")],
          PostToolUse: [record("Read")],
        },
      },
    }),
  );
  await mkdir(join(home.home, ".orvlet", "commands"), { recursive: true });
  await writeFile(join(home.home, ".orvlet", "commands", "shout.md"), "---\ndescription: Shouts\n---\nSHOUT-TEMPLATE-EXPANDED $ARGUMENTS\n");
  await mkdir(join(home.workspace, ".orvlet", "rules"), { recursive: true });
  await writeFile(join(home.workspace, ".orvlet", "rules", "demo.md"), "RULE-BODY-MARKER-ONE\n");
  await writeFile(join(home.workspace, ".orvlet", "rules", "other.md"), "RULE-BODY-MARKER-TWO\n");
  await writeFile(join(home.workspace, "traced.txt"), "file read by the model\n");
});

after(async () => {
  await model.close();
  await home.cleanup();
});

const hookRecords = async () =>
  (await readFile(hookLog, "utf8").catch(() => ""))
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);

test("prompt meta parsing: verbatim flag, W3C trace context, and text-only verbatim content", () => {
  assert.deepEqual(parsePromptMeta(undefined, "s"), {});
  assert.deepEqual(parsePromptMeta({ orvlet: { verbatim: true } }, "s"), { verbatim: true });
  assert.deepEqual(parsePromptMeta({ orvlet: { verbatim: false } }, "s"), {});
  assert.throws(() => parsePromptMeta({ orvlet: { verbatim: "yes" } }, "s"), /verbatim must be true or false/u);
  const trace = parsePromptMeta({ traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", tracestate: "vendor=a" }, "sess_1");
  assert.equal(trace.traceContext?.traceId, "0af7651916cd43dd8448eb211c80319c");
  assert.equal(trace.traceContext?.spanId, "b7ad6b7169203331");
  assert.equal(trace.traceContext?.attributes?.["trace.state"], "vendor=a");
  for (const bad of ["", "00-short-b7ad6b7169203331-01", "01-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", "00-00000000000000000000000000000000-b7ad6b7169203331-01", "00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01", "00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01"]) {
    assert.throws(() => parsePromptMeta({ traceparent: bad }, "s"), /not a valid W3C trace context/u, bad);
  }
  assert.throws(() => parsePromptMeta({ tracestate: "a=b" }, "s"), /needs _meta.traceparent/u);
  assert.equal(parseTraceparent("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00")?.flags, "00");
  assert.deepEqual(verbatimPromptInput([{ type: "text", text: "a " }, { type: "text", text: "/b\n" }]), { text: "a /b\n" });
  assert.throws(() => verbatimPromptInput([{ type: "text", text: "x" }, { type: "resource_link", uri: "file:///a", name: "a" }]), /text and images only/u);
  assert.throws(() => verbatimPromptInput([{ type: "resource", resource: { uri: "file:///a", text: "t" } }]), /text and images only/u);
});

test("a verbatim prompt reaches the model exactly as written: no command, slash, shell or rule expansion", { timeout: 240_000 }, async () => {
  model.script.length = 0;
  const agent = await startAgent(home);
  try {
    const sessionId = await newSession(agent, home.workspace);
    await agent.client.call("session/set_mode", { sessionId, modeId: "edit" });
    const send = async (text: string, meta?: Record<string, unknown>) => {
      model.script.push({ text: ["ok"] });
      const askedBefore = agent.client.serverRequests.length;
      const updatesBefore = agent.client.updates(sessionId).length;
      const requestsBefore = model.turnRequests.length;
      const response = await agent.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text }], ...(meta ? { _meta: meta } : {}) });
      assert.equal((response.result as { stopReason?: string } | undefined)?.stopReason, "end_turn", JSON.stringify(response));
      await new Promise((resolve) => setTimeout(resolve, 200));
      const updates = agent.client.updates(sessionId).slice(updatesBefore);
      return {
        toolCalls: updates.filter((update) => update.sessionUpdate === "tool_call").length,
        asked: agent.client.serverRequests.length - askedBefore,
        // Everything the model was sent for this prompt (memory extraction after the turn included).
        sent: JSON.stringify(model.turnRequests.slice(requestsBefore).map((request) => (request.messages as unknown[]).slice(-8))),
      };
    };

    // Control: without verbatim a slash command is expanded, `@rule:` reads the rule file and a `!` line runs a command.
    const slash = await send("/shout alpha");
    assert.match(slash.sent, /SHOUT-TEMPLATE-EXPANDED alpha/u);
    const ruled = await send("Please follow @rule:demo now");
    assert.match(ruled.sent, /RULE-BODY-MARKER-ONE/u, "the @rule: reference read the rule file into the model's context");
    const shell = await send("!echo composer-ran-marker");
    assert.ok(shell.toolCalls >= 1, "the ! line became a Bash tool call");

    // Verbatim: the same texts are just text.
    const verbatim = { orvlet: { verbatim: true } };
    const slashLiteral = await send("/shout beta", verbatim);
    assert.match(slashLiteral.sent, /\/shout beta/u);
    assert.doesNotMatch(slashLiteral.sent, /SHOUT-TEMPLATE-EXPANDED beta/u, "the slash command was not dispatched");
    const ruleLiteral = await send("Please follow @rule:other now", verbatim);
    assert.equal(ruleLiteral.toolCalls, 0, "no file was read for the @ reference");
    assert.match(ruleLiteral.sent, /Please follow @rule:other now/u);
    assert.doesNotMatch(ruleLiteral.sent, /RULE-BODY-MARKER-TWO/u);
    const shellLiteral = await send("!echo composer-ran-verbatim", verbatim);
    assert.equal(shellLiteral.toolCalls, 0, "no command was run");
    assert.equal(shellLiteral.asked, 0, "and nothing was asked");
    assert.match(shellLiteral.sent, /!echo composer-ran-verbatim/u, "the model got the text, as an ordinary turn");
    assert.doesNotMatch(shellLiteral.sent, /Output of `echo composer-ran-verbatim`/u);
    const diffLiteral = await send("What does @diff and @git:HEAD mean?", verbatim);
    assert.equal(diffLiteral.toolCalls, 0);
    assert.equal(diffLiteral.asked, 0);
    assert.match(diffLiteral.sent, /What does @diff and @git:HEAD mean\?/u);

    // Several text blocks are joined with no separator; links and resources are refused.
    model.script.push({ text: ["ok"] });
    const joined = await agent.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "line one\n" }, { type: "text", text: "/shout two" }], _meta: verbatim });
    assert.equal((joined.result as { stopReason?: string } | undefined)?.stopReason, "end_turn", JSON.stringify(joined));
    assert.match(JSON.stringify(model.turnRequests.map((request) => (request.messages as unknown[]).slice(-4))), /line one\\n\/shout two/u);
    const link = await agent.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "see" }, { type: "resource_link", uri: "file:///etc/passwd", name: "passwd" }], _meta: verbatim });
    assert.equal(code(link), -32602);
    assert.match((link.error as { message: string }).message, /text and images only/u);
    const badFlag = await agent.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "x" }], _meta: { orvlet: { verbatim: "true" } } });
    assert.equal(code(badFlag), -32602);
    // The stored message is the written text too (the transcript shows what was typed).
    const turns = await agent.client.call("_orvlet/session/list_turns", { sessionId });
    const previews = (turns.result as { turns: Array<{ preview: string }> }).turns.map((turn) => turn.preview);
    assert.ok(previews.includes("/shout beta") && previews.includes("!echo composer-ran-verbatim"), JSON.stringify(previews));
  } finally {
    await agent.stop();
  }
});

test("the caller's trace context becomes the turn's trace: model, tool and hook records carry it, with a prompt id", { timeout: 240_000 }, async () => {
  model.script.length = 0;
  const agent = await startAgent(home);
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const callerSpan = "00f067aa0ba902b7";
  try {
    const sessionId = await newSession(agent, home.workspace);
    await agent.client.call("session/set_mode", { sessionId, modeId: "edit" });
    const before = (await hookRecords()).length;
    model.script.push(
      { toolCall: { id: "call_read_1", name: "Read", arguments: { file_path: join(home.workspace, "traced.txt") } } },
      { text: ["Read it."] },
    );
    const prompted = await agent.client.call("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "Read traced.txt" }],
      _meta: { traceparent: `00-${traceId}-${callerSpan}-01`, tracestate: "acme=prod" },
    });
    assert.deepEqual(prompted.result, { stopReason: "end_turn" }, JSON.stringify(prompted.error));
    const records = (await hookRecords()).slice(before);
    const byEvent = (name: string) => records.filter((record) => record.hookEventName === name || record.hook_event_name === name);
    assert.ok(byEvent("UserPromptSubmit").length >= 1 && byEvent("PreToolUse").length >= 1 && byEvent("PostToolUse").length >= 1, JSON.stringify(records.map((record) => record.hookEventName)));
    for (const record of records) {
      assert.equal(record.traceId, traceId, `${String(record.hookEventName)} carries the caller's trace id`);
      assert.ok(typeof record.prompt_id === "string" && record.prompt_id === record.turnId, "the hook payload carries the prompt id (the turn id)");
    }
    const promptIds = new Set(records.map((record) => record.prompt_id));
    assert.equal(promptIds.size, 1, "one prompt, one id across the user-prompt and tool hooks");

    // Local logs for the run carry the trace and name the caller's span as the parent.
    const logsRoot = join(home.home, ".orvlet");
    const lines: Array<Record<string, unknown>> = [];
    const walk = async (dir: string, depth = 0) => {
      if (depth > 5) return;
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path, depth + 1);
        else if (/\.(jsonl|log)$/u.test(entry.name))
          for (const line of (await readFile(path, "utf8").catch(() => "")).split("\n"))
            if (line.includes(traceId)) lines.push(JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>);
      }
    };
    await walk(logsRoot);
    const events = new Set(lines.map((line) => String(line.event)));
    for (const expected of ["model.request.started", "model.request.completed", "tool.call.started", "tool.call.completed", "turn.completed"])
      assert.ok(events.has(expected), `${expected} is recorded under the caller's trace (${[...events].join(", ")})`);
    // Spans form a tree: model requests and tool calls hang under the turn, which hangs under the caller's span.
    const parentOf = new Map(lines.filter((entry) => entry.spanId && entry.parentSpanId).map((entry) => [String(entry.spanId), String(entry.parentSpanId)]));
    const reachesCaller = (spanId: string) => {
      for (let hop = 0, current: string | undefined = spanId; hop < 8 && current; hop += 1, current = parentOf.get(current)) if (current === callerSpan) return true;
      return false;
    };
    const nested = lines.filter((entry) => String(entry.event).startsWith("model.request.") || String(entry.event).startsWith("tool.call."));
    assert.ok(nested.length >= 4);
    for (const line of nested) assert.ok(reachesCaller(String(line.spanId)), `${String(line.event)} (span ${String(line.spanId)}) nests under the caller's span`);
    assert.ok(lines.length > 0, "the local logs contain records of the caller's trace");
    assert.ok(lines.some((line) => line.parentSpanId === callerSpan), "records of the run name the caller's span as parent");
    assert.ok(lines.some((line) => (line.context as Record<string, unknown> | undefined)?.["trace.state"] === "acme=prod"), `tracestate is carried: ${JSON.stringify(lines.slice(0, 3))}`);

    // Without a trace context the run gets a trace of its own.
    model.script.push({ text: ["No trace given."] });
    const mark = (await hookRecords()).length;
    await agent.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "again" }] });
    const own = (await hookRecords()).slice(mark).filter((record) => record.hookEventName === "UserPromptSubmit");
    assert.ok(own.length === 1 && own[0]!.traceId !== traceId);

    // Malformed values are refused, and nothing runs.
    const requests = model.turnRequests.length;
    for (const bad of [{ traceparent: "not-a-traceparent" }, { traceparent: `00-${"0".repeat(32)}-${callerSpan}-01` }, { tracestate: "a=b" }]) {
      const refused = await agent.client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "x" }], _meta: bad });
      assert.equal(code(refused), -32602, JSON.stringify(bad));
    }
    assert.equal(model.turnRequests.length, requests);
  } finally {
    await agent.stop();
  }
});
