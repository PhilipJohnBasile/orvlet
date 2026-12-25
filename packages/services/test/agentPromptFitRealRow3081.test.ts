// Row 3081: real Check runs of the installed agents against a scripted loopback model (it echoes the challenge
// token in all three protocols). Each agent's first request is the agent's own startup prompt; the service records
// its size per installed version. Opt-in: ORVLET_TEST_PROMPT_FIT=1 (needs the agents on PATH).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AGENT_LAUNCHER_TARGETS } from "@orvlet/shared/agent-launchers";
import { createAgentLauncherService } from "../src/agent-launchers/agentLauncherService.js";

const enabled = process.env.ORVLET_TEST_PROMPT_FIT === "1";
const MODEL = "scripted-model";
const sse = (events: Array<[string | null, unknown]>) =>
  events.map(([name, data]) => `${name ? `event: ${name}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join("");

function reply(path: string, token: string, stream: boolean): { type: string; body: string } {
  if (path.endsWith("/messages")) {
    if (!stream) return { type: "application/json", body: JSON.stringify({ id: "m1", type: "message", role: "assistant", model: MODEL, content: [{ type: "text", text: token }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }) };
    return { type: "text/event-stream", body: sse([
      ["message_start", { type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: MODEL, content: [], usage: { input_tokens: 1, output_tokens: 1 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: token } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }],
      ["message_stop", { type: "message_stop" }],
    ]) };
  }
  if (path.endsWith("/responses")) {
    const item = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: token, annotations: [] }] };
    const response = { id: "resp_1", object: "response", status: "completed", model: MODEL, output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    if (!stream) return { type: "application/json", body: JSON.stringify(response) };
    return { type: "text/event-stream", body: sse([
      ["response.created", { type: "response.created", response: { ...response, status: "in_progress", output: [] } }],
      ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } }],
      ["response.content_part.added", { type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }],
      ["response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: token }],
      ["response.output_text.done", { type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text: token }],
      ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
      ["response.completed", { type: "response.completed", response }],
    ]) };
  }
  const completion = { id: "c1", object: "chat.completion", created: 1, model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: token }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
  if (!stream) return { type: "application/json", body: JSON.stringify(completion) };
  return { type: "text/event-stream", body: sse([
    [null, { id: "c1", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: { role: "assistant", content: token }, finish_reason: null }] }],
    [null, { id: "c1", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }],
    [null, "[DONE]"],
  ]) };
}

test("Check records each installed agent's startup prompt size per version", { skip: !enabled, timeout: 15 * 60_000 }, async () => {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = (request.url ?? "").split("?")[0]!;
      if (request.method === "GET") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
        return;
      }
      const text = Buffer.concat(chunks).toString("utf8");
      const token = /ORVLET_CHECK_[0-9a-f]{32}/u.exec(text)?.[0] ?? "ok";
      let stream = false;
      try { stream = (JSON.parse(text) as { stream?: boolean }).stream === true; } catch { /* not JSON */ }
      const out = reply(path, token, stream);
      response.writeHead(200, { "content-type": out.type });
      response.end(out.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const home = await mkdtemp(join(tmpdir(), "orvlet-prompt-fit-"));
  const env = (): NodeJS.ProcessEnv => ({ ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi") });
  const service = createAgentLauncherService({ env, stateDir: join(home, "state") });
  const lines: string[] = [];
  try {
    for (const id of ["claude-code", "codex", "opencode", "pi"] as const) {
      const target = AGENT_LAUNCHER_TARGETS.find((entry) => entry.id === id)!;
      const protocol = target.protocols[0]!;
      const request = { targetId: id, endpoint: { baseUrl: `http://127.0.0.1:${port}/v1`, protocol }, model: MODEL } as const;
      try {
        if (target.setup) {
          const preview = await service.previewSetup({ request });
          await service.applySetup({ request, beforeSha256: preview.beforeSha256 });
        }
        const record = await service.check({ request });
        lines.push(`${id}: ${record.result}`);
      } catch (error) {
        lines.push(`${id}: error ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const listed = await service.list();
    const measured = listed.targets.filter((entry) => entry.promptMeasurement);
    for (const entry of listed.targets) lines.push(`${entry.id}: ${entry.promptMeasurement ? `${entry.promptMeasurement.tokens} tokens, version ${entry.promptMeasurement.agentVersion}` : "no measurement"}`);
    console.log(`\nPrompt-fit measurements:\n${lines.join("\n")}`);
    assert.ok(measured.length >= 1, `at least one agent recorded a measurement:\n${lines.join("\n")}`);
    for (const entry of measured) {
      assert.ok(entry.promptMeasurement!.tokens > 100, `${entry.id} startup prompt is more than the check sentence`);
      assert.notEqual(entry.promptMeasurement!.agentVersion, "");
    }
    const stored = JSON.parse(await readFile(join(home, "state", "prompt-fit.json"), "utf8")) as { entries: Array<{ agentId: string; agentVersion: string }> };
    assert.ok(stored.entries.every((entry) => entry.agentVersion.length > 0), "each stored size names the agent version");
  } finally {
    service.disposeAll();
    server.close();
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
  }
});
