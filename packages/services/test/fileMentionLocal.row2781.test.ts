import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFileMentionCalls } from "../src/model-provider/orvletEngineFileMentions.js";

const fail = (message: string) => new Error(message);

function engine(answers: Array<unknown>): { call: (path: string) => Promise<Response>; paths: string[]; bodies: unknown[] } {
  const paths: string[] = [];
  const bodies: unknown[] = [];
  return {
    paths,
    bodies,
    call: async (path: string, init?: { body?: string }) => {
      paths.push(path);
      bodies.push(init?.body ? JSON.parse(init.body) : undefined);
      const answer = answers.shift();
      return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
}

describe("file mention calls through the Orvlet Engine (row 2781)", () => {
  it("counts text with the named model and returns the engine's token count", async () => {
    const { call, paths, bodies } = engine([{ tokens: [1, 2, 3, 4], model: "mlx/qwen" }]);
    const calls = createFileMentionCalls(call as never, fail);
    const result = await calls.fileMentionLocal({ action: "tokenize", model: "mlx/qwen", text: "hello there" });
    assert.deepEqual(result, { ok: true, action: "tokenize", tokens: 4, model: "mlx/qwen" });
    assert.deepEqual(paths, ["/tokenize"]);
    assert.deepEqual(bodies[0], { model: "mlx/qwen", content: "hello there", add_special: false, parse_special: false });
  });

  it("writes a summary, trims it and counts the summary that will be sent", async () => {
    const { call, paths, bodies } = engine([
      { model: "mlx/qwen", choices: [{ message: { content: "Summary: It exports greet()." } }] },
      { model: "mlx/qwen", tokens: [1, 2] },
    ]);
    const calls = createFileMentionCalls(call as never, fail);
    const result = await calls.fileMentionLocal({ action: "summarize", model: "mlx/qwen", path: "src/a.ts", text: "export function greet(){}" });
    assert.deepEqual(result, { ok: true, action: "summarize", summary: "It exports greet().", tokens: 2, model: "mlx/qwen" });
    assert.deepEqual(paths, ["/chat/completions", "/tokenize"]);
    const request = bodies[0] as { messages: Array<{ role: string; content: string }>; temperature: number; max_tokens: number };
    assert.equal(request.temperature, 0);
    assert.equal(request.max_tokens, 320);
    assert.match(request.messages[1]!.content, /src\/a\.ts[\s\S]*export function greet/u);
    assert.equal((bodies[1] as { content: string }).content, "It exports greet().", "the summary text is what gets counted");
  });

  it("refuses a missing path, an empty answer and a malformed engine answer", async () => {
    const missingPath = createFileMentionCalls(engine([]).call as never, fail);
    await assert.rejects(missingPath.fileMentionLocal({ action: "summarize", text: "x" }), /needs the file's path/u);
    const empty = createFileMentionCalls(engine([{ choices: [{ message: { content: "   " } }] }]).call as never, fail);
    await assert.rejects(empty.fileMentionLocal({ action: "summarize", path: "a.ts", text: "x" }), /empty summary/u);
    const malformed = createFileMentionCalls(engine([{ nope: true }]).call as never, fail);
    await assert.rejects(malformed.fileMentionLocal({ action: "tokenize", text: "x" }), /cannot read/u);
  });
});
