// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/decide-exec.test.ts
// `/decide` from scripts (specs/typed-decisions.md): the built CLI's `orvlet exec` runs the runtime
// command against a scripted OpenAI-compatible server on 127.0.0.1 in an isolated home. The model
// has no structured output here, so the request carries the instruction only. Needs the CLI build.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { createIsolatedHome, runCli } from "./headless-harness.ts";

test("orvlet exec '/decide …' prints the decision from a local model", { timeout: 120_000 }, async () => {
  const decisionBodies: Record<string, unknown>[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      if (!String(request.url).includes("/chat/completions")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
        return;
      }
      const system = (body.messages as { role: string; content: unknown }[]).find((message) => message.role === "system");
      const isDecision = String(system?.content ?? "").startsWith("You make one decision.");
      if (isDecision) decisionBodies.push(body);
      const text = isDecision ? '```json\n{"answer": "medium"}\n```' : "Fixture title";
      const base = { id: "fixture", created: 1, model: "fixture-model" };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const home = await createIsolatedHome((server.address() as { port: number }).port);
  try {
    const run = await runCli(["exec", "/decide How risky is this change? -- low | medium | high"], {
      env: home.env,
      cwd: home.workspace,
    });
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /Decision on "How risky is this change\?": medium \(fixture\/fixture-model\)/u);
    assert.equal(decisionBodies.length, 1);
    assert.equal(decisionBodies[0]!.response_format, undefined, "no schema for a model without structured output");
    const user = (decisionBodies[0]!.messages as { role: string; content: unknown }[]).find((message) => message.role === "user");
    assert.match(JSON.stringify(user?.content), /1\. \\"low\\"\\n2\. \\"medium\\"\\n3\. \\"high\\"/u);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await home.cleanup();
  }
});
