// Run with: pnpm exec tsx --test packages/services/test/agentLauncherRealCli.row355.test.ts
// Rows 355/535: Check runs the REAL installed third-party agent CLIs (opencode, codex, claude, pi, hermes) once
// against a scripted loopback model server, with an isolated HOME. Skipped per agent when it is not
// installed. Nothing leaves 127.0.0.1; no credential of the user is read.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { AgentLauncherRequest } from "@orvlet/shared/agent-launchers";
import { createAgentLauncherService } from "../src/agent-launchers/agentLauncherService.js";
import { delimiter } from "node:path";

const REAL = [
  { id: "opencode", command: "opencode", protocol: "openai-chat", model: "scripted-model" },
  { id: "codex", command: "codex", protocol: "openai-responses", model: "scripted-model" },
  { id: "claude-code", command: "claude", protocol: "anthropic-messages", model: "claude-sonnet-4-5" },
  // Pi and Hermes need Set up first: the test runs the product's own preview and apply in the throwaway HOME.
  { id: "pi", command: "pi", protocol: "openai-chat", model: "scripted-model", setUp: true },
  { id: "hermes", command: "hermes", protocol: "openai-chat", model: "scripted-model", setUp: true },
] as Array<{ id: string; command: string; protocol: string; model: string; setUp?: boolean }>;

async function scriptedModel(t: test.TestContext, seen: string[]): Promise<string> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push(req.url ?? "");
      const token = /ORVLET_CHECK_[0-9a-f]{32}/.exec(body)?.[0] ?? "no-token";
      const stream = /"stream":\s*true/.test(body);
      const sse = (events: Array<[string, unknown]>) => {
        res.setHeader("content-type", "text/event-stream");
        res.end(events.map(([e, d]) => `event: ${e}\ndata: ${typeof d === "string" ? d : JSON.stringify(d)}\n\n`).join(""));
      };
      const url = req.url ?? "";
      if (url.includes("/chat/completions")) {
        if (!stream) {
          res.setHeader("content-type", "application/json");
          return void res.end(JSON.stringify({ id: "c", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: token } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
        }
        const chunk = (delta: object, finish: string | null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
        return sse([["message", chunk({ role: "assistant", content: "" }, null)], ["message", chunk({ content: token }, null)], ["message", { ...chunk({}, "stop"), usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }], ["message", "[DONE]"]]);
      }
      if (url.includes("/responses")) {
        const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
        const item = { type: "message", role: "assistant", id: "i1", content: [{ type: "output_text", text: token }] };
        return sse([
          ["response.created", { type: "response.created", response: { id: "r1" } }],
          ["response.output_item.done", { type: "response.output_item.done", item }],
          ["response.completed", { type: "response.completed", response: { id: "r1", usage } }],
        ]);
      }
      if (url.includes("/messages")) {
        return sse([
          ["message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 1, output_tokens: 1 } } }],
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: token } }],
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }],
          ["message_stop", { type: "message_stop" }],
        ]);
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const a = server.address();
  assert.ok(a && typeof a === "object");
  return `http://127.0.0.1:${a.port}/v1`;
}

for (const agent of REAL) {
  test(`real ${agent.command} CLI: Check reaches the loopback model`, async (t) => {
    const realPath = (process.env.PATH ?? "").split(delimiter).map((d) => join(d, agent.command)).find((p) => existsSync(p));
    if (!realPath) return t.skip(`${agent.command} not installed`);
    // A wrapper whose target binary is gone cannot execute at all (exit 126/127): that install is
    // broken on this machine, which Check would honestly record as failed; it is not wire evidence.
    const probe = spawnSync(realPath, ["--version"], { encoding: "utf8", timeout: 15_000 });
    if (probe.error || probe.status === 126 || probe.status === 127) {
      return t.skip(`${agent.command} is installed but cannot execute on this machine (${probe.stderr?.trim().split("\n")[0] ?? probe.error?.message})`);
    }
    const home = await mkdtemp(join(tmpdir(), "orvlet-real-cli-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    await symlink(realPath, join(bin, agent.command));
    const seen: string[] = [];
    const baseUrl = await scriptedModel(t, seen);
    const service = createAgentLauncherService({
      env: () => ({ HOME: home, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` }),
      stateDir: join(home, "state"),
      checkTimeoutMs: 60_000,
    });
    const request: AgentLauncherRequest = { targetId: agent.id, endpoint: { baseUrl, protocol: agent.protocol }, model: agent.model };
    if (agent.setUp) {
      const preview = await service.previewSetup({ request });
      await service.applySetup({ request, beforeSha256: preview.beforeSha256, previewSha256: preview.previewSha256 });
    }
    const record = await service.check({ request });
    t.diagnostic(`${agent.command}: ${record.result} exit=${record.exitCode} requests=${seen.join(",")} tail=${record.outputTail}`);
    assert.ok(seen.length > 0, `real ${agent.command} must call the loopback endpoint (${record.outputTail})`);
    assert.equal(record.result, "passed", JSON.stringify(record));
  });
}
