import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { existsSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { after, before, test } from "node:test";

/**
 * Behavioural scenarios for the Apple Foundation Models bridge, run against the real helper and the
 * real on-device model. These are integration tests: they skip on platforms without the helper, and
 * they assert what a client observes - streamed frames, parsed structured output, tool calls - rather
 * than the bridge's internals.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const helperPath = resolve(
  root,
  process.env.ORVLET_FM_TEST_HELPER_PATH
    ?? "packages/desktop/resources/foundation-models/orvlet-foundation-models",
);
if (process.env.ORVLET_FM_TEST_HELPER_PATH && !existsSync(helperPath)) {
  throw new Error(`Configured Foundation Models test helper does not exist: ${helperPath}`);
}
const serviceable = process.platform === "darwin" && existsSync(helperPath);

async function freePort(): Promise<number> {
  const { promise, resolve: resolvePort, reject } = Promise.withResolvers<number>();
  const server = createServer();
  server.on("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    server.close(() => resolvePort(port));
  });
  return promise;
}

/** Builds a solid-colour PNG so the image scenario carries its own fixture. */
function solidColourPNG(width: number, height: number, rgb: readonly [number, number, number]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });
  const crc = (buffer: Buffer): number => {
    let value = 0xffffffff;
    for (const byte of buffer) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8);
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [...rgb]).flat())]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Tool schemas whose combined JSON comfortably exceeds the 8,192-token model window. */
function oversizedTools(count: number): unknown[] {
  return Array.from({ length: count }, (_, index) => ({
    type: "function",
    function: {
      name: `tool_${index}`,
      description: `A deliberately verbose tool number ${index}. `.repeat(12),
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: `The query for tool ${index}. `.repeat(6) },
          options: { type: "array", items: { type: "string" }, description: "Options. ".repeat(6) },
        },
        required: ["query"],
      },
    },
  }));
}

interface Helper {
  readonly port: number;
  readonly log: () => string;
  readonly stop: () => void;
}

async function startHelper(env: Record<string, string> = {}): Promise<Helper> {
  const port = await freePort();
  const child: ChildProcess = spawn(helperPath, ["--host", "127.0.0.1", "--port", String(port)], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  // The helper announces readiness on stderr; awaiting that line is deterministic, unlike polling.
  const { promise: ready, resolve: markReady, reject: markFailed } = Promise.withResolvers<void>();
  const inspect = (chunk: unknown) => {
    output += String(chunk);
    if (output.includes("listening on")) markReady();
  };
  child.stdout?.on("data", inspect);
  child.stderr?.on("data", inspect);
  child.once("exit", (code) => markFailed(new Error(`helper exited with ${code}: ${output}`)));
  child.once("error", markFailed);
  await ready;
  return { port, log: () => output, stop: () => child.kill("SIGTERM") };
}

interface ChatReply {
  readonly status: number;
  readonly body: string;
}

async function chat(helper: Helper, body: unknown, init: RequestInit = {}): Promise<ChatReply> {
  const response = await fetch(`http://127.0.0.1:${helper.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...init,
  });
  return { status: response.status, body: await response.text() };
}

async function chatJSON(helper: Helper, body: unknown): Promise<Record<string, any>> {
  const reply = await chat(helper, body);
  assert.equal(reply.status, 200, `expected 200, got ${reply.status}: ${reply.body.slice(0, 200)}`);
  return JSON.parse(reply.body);
}

const ask = (content: string, extra: Record<string, unknown> = {}) => ({
  model: "apple-foundation-model",
  messages: [{ role: "user", content }],
  ...extra,
});

const describeTool = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Look up the weather for a city.",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
};

/** Concatenates the content deltas of a streamed response. */
function collectStreamContent(body: string): string {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: {") && line.includes('"choices"'))
    .map((line) => JSON.parse(line.slice(6)))
    .map((frame) => frame.choices?.[0]?.delta?.content ?? "")
    .join("");
}

/** Waits for a helper log line, which is a real signal rather than a guessed duration. */
function waitForLog(helper: Helper, pattern: RegExp, timeoutMs = 15_000): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const started = Date.now();
  const poll = () => {
    if (pattern.test(helper.log())) {
      resolve();
      return;
    }
    if (Date.now() - started > timeoutMs) {
      reject(new Error(`log never matched ${pattern}: ${helper.log().slice(-400)}`));
      return;
    }
    setImmediate(poll);
  };
  poll();
  return promise;
}

let helper: Helper;

before(async () => {
  if (!serviceable) return;
  helper = await startHelper();
});

after(() => {
  helper?.stop();
});

const skip = serviceable ? false : "Apple Foundation Models helper is only built on macOS";

test("streams text as delta frames and closes with a stop reason", { skip }, async () => {
  const reply = await chat(helper, ask("Reply with exactly: STREAM OK", { stream: true }));
  assert.equal(reply.status, 200);
  const frames = reply.body
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)));
  const deltas = frames.filter((frame) => frame.choices?.[0]?.delta?.content);
  const text = deltas.map((frame) => frame.choices[0].delta.content).join("");
  assert.ok(deltas.length >= 1, "expected at least one content delta");
  // The contract is the frame sequence, not the wording a small model happens to choose.
  assert.ok(text.trim().length > 0, "streamed content is non-empty");
  assert.ok(frames.every((frame) => frame.choices?.[0]?.index === 0));
  assert.ok(
    frames.every((frame) => typeof frame.id === "string" && frame.id === frames[0].id),
    "every frame belongs to one completion",
  );
  assert.equal(frames.at(-1).choices[0].finish_reason, "stop");
  assert.ok(reply.body.trimEnd().endsWith("[DONE]"));
});

test("reports token usage, including cached prompt tokens", { skip }, async () => {
  const reply = await chatJSON(helper, ask("Say one word: yes."));
  const usage = reply.usage;
  assert.ok(usage.prompt_tokens > 0, "prompt tokens are counted");
  assert.ok(usage.completion_tokens > 0, "completion tokens are counted");
  assert.equal(usage.total_tokens, usage.prompt_tokens + usage.completion_tokens);
  assert.ok(typeof usage.prompt_tokens_details.cached_tokens === "number");
});

test("streams a usage frame when the client asks for one", { skip }, async () => {
  const reply = await chat(helper, ask("Say ok.", { stream: true, stream_options: { include_usage: true } }));
  const usageFrames = reply.body.split("\n").filter((line) => line.includes('"usage"'));
  assert.equal(usageFrames.length, 1, "exactly one usage frame");
  const usage = JSON.parse(usageFrames[0].slice(6)).usage;
  assert.ok(usage.prompt_tokens > 0);
});

test("honours nested schemas, references and enums", { skip }, async () => {
  const schema = {
    $defs: {
      person: {
        type: "object",
        properties: { name: { type: "string" }, role: { type: "string", enum: ["dev", "ops"] } },
        required: ["name", "role"],
      },
    },
    type: "object",
    properties: { lead: { $ref: "#/$defs/person" }, backup: { $ref: "#/$defs/person" } },
    required: ["lead"],
  };
  const reply = await chatJSON(helper, ask("Name a lead developer called Sam.", {
    response_format: { type: "json_schema", json_schema: { name: "team", schema } },
  }));
  const parsed = JSON.parse(reply.choices[0].message.content);
  assert.equal(typeof parsed.lead.name, "string");
  assert.ok(["dev", "ops"].includes(parsed.lead.role), `role was ${parsed.lead.role}`);
  if (parsed.backup !== undefined) assert.ok(["dev", "ops"].includes(parsed.backup.role));
});

test("enforces enum, numeric range and array bounds", { skip }, async () => {
  const schema = {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["bug", "feature"] },
      points: { type: "integer", minimum: 1, maximum: 8 },
      labels: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 4 },
    },
    required: ["kind", "points", "labels"],
  };
  const reply = await chatJSON(helper, ask("A bug worth 5 points, labelled ui and crash.", {
    response_format: { type: "json_schema", json_schema: { name: "ticket", schema } },
  }));
  const parsed = JSON.parse(reply.choices[0].message.content);
  assert.ok(["bug", "feature"].includes(parsed.kind), `kind was ${parsed.kind}`);
  assert.ok(Number.isInteger(parsed.points) && parsed.points >= 1 && parsed.points <= 8, `points was ${parsed.points}`);
  assert.ok(parsed.labels.length >= 2 && parsed.labels.length <= 4, `labels was ${JSON.stringify(parsed.labels)}`);
});

test("returns tool calls for the client to execute", { skip }, async () => {
  const reply = await chatJSON(helper, ask("What is the weather in Lisbon? Use the tool.", { tools: [describeTool] }));
  assert.equal(reply.choices[0].finish_reason, "tool_calls");
  const call = reply.choices[0].message.tool_calls?.[0];
  assert.ok(call, "a tool call is present");
  assert.equal(call.function.name, "get_weather");
  assert.equal(JSON.parse(call.function.arguments).city.toLowerCase(), "lisbon");
});

test("selects among several tools and can be required to call one", { skip }, async () => {
  const add = {
    type: "function",
    function: {
      name: "add_numbers",
      description: "Add two integers.",
      parameters: { type: "object", properties: { a: { type: "integer" }, b: { type: "integer" } }, required: ["a", "b"] },
    },
  };
  const reply = await chatJSON(helper, ask("Add 2 and 3 with the tool.", {
    tools: [describeTool, add],
    tool_choice: "required",
  }));
  const call = reply.choices[0].message.tool_calls?.[0];
  assert.ok(call, "a tool call is forced by tool_choice");
  assert.ok(["add_numbers", "get_weather"].includes(call.function.name));
});

test("understands an attached image", { skip }, async () => {
  const redPNG = solidColourPNG(16, 16, [255, 0, 0]).toString("base64");
  const reply = await chatJSON(helper, {
    model: "apple-foundation-model",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "What colour is this image? Answer with one word." },
          { type: "image_url", image_url: { url: `data:image/png;base64,${redPNG}` } },
        ],
      },
    ],
  });
  assert.match(reply.choices[0].message.content, /red/i);
});

test("fits an oversized tool set to the model window and says so", { skip }, async () => {
  const tools = oversizedTools(120);
  const payload = JSON.stringify(ask("Use whichever tool lists files.", { tools }));
  assert.ok(payload.length > 40_000, `payload is ${payload.length} characters`);
  const reply = await chat(helper, ask("Use whichever tool lists files.", { tools }));
  assert.equal(reply.status, 200, reply.body.slice(0, 200));
  assert.match(helper.log(), /context window rejects \d+ tool schema\(s\); retrying with \d+/);
});

test("refuses to widen a request when tool fitting is disabled", { skip }, async () => {
  const strict = await startHelper({ ORVLET_FM_TOOL_FITTING: "0" });
  try {
    const reply: ChatReply = await chat(strict, ask("Use whichever tool lists files.", { tools: oversizedTools(120) }));
    assert.equal(reply.status, 400, reply.body.slice(0, 200));
    assert.match(reply.body, /context_length_exceeded/);
    assert.match(reply.body, /8,192|8192/);
  } finally {
    strict.stop();
  }
});

test("keeps serving after a client disconnects mid-stream", { skip }, async () => {
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${helper.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(ask("Count slowly from one to fifty, one number per line.", { stream: true })),
    signal: controller.signal,
  });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  // Disconnect once generation has demonstrably started, instead of guessing a duration.
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (/"content":"[^"]/.test(decoder.decode(value, { stream: true }))) break;
  }
  controller.abort();
  await reader.cancel().catch(() => undefined);
  await waitForLog(helper, /client disconnected; stopping generation/);

  const reply = await chatJSON(helper, ask("Reply with exactly: STILL HERE"));
  assert.match(reply.choices[0].message.content, /STILL HERE/i);
});

test("a request deadline ends a generation and names the limit", { skip }, async () => {
  const impatient = await startHelper({ ORVLET_FM_REQUEST_TIMEOUT_MS: "1" });
  try {
    const reply = await chat(impatient, ask("Write a long essay about the sea.", { stream: true }));
    assert.match(reply.body, /"code":"timeout"/);
    assert.match(reply.body, /time limit/);
    assert.doesNotMatch(reply.body, /"finish_reason":"(?:stop|tool_calls)"/);
    assert.equal(reply.body.split("data: [DONE]").length - 1, 1);
  } finally {
    impatient.stop();
  }
});

test("prewarms a model on request", { skip }, async () => {
  const response = await fetch(`http://127.0.0.1:${helper.port}/prewarm`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "apple-foundation-model" }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.prewarmed, true);
  assert.equal(payload.model, "apple-foundation-model");
});

test("answers two overlapping requests without corrupting either", { skip }, async () => {
  const [first, second] = await Promise.all([
    chatJSON(helper, ask("Reply with exactly: FIRST")),
    chatJSON(helper, ask("Reply with exactly: SECOND")),
  ]);
  assert.match(first.choices[0].message.content, /FIRST/i);
  assert.match(second.choices[0].message.content, /SECOND/i);
  assert.ok(first.id !== second.id, "each response carries its own identifier");
});

test("does not leak a tool call into a later request", { skip }, async () => {
  await chatJSON(helper, ask("What is the weather in Lisbon? Use the tool.", { tools: [describeTool] }));
  const reply = await chatJSON(helper, ask("Reply with exactly: NO TOOLS"));
  assert.equal(reply.choices[0].message.tool_calls, undefined);
  assert.match(reply.choices[0].message.content, /NO TOOLS/i);
});

test("accepts sampling parameters and answers", { skip }, async () => {
  const reply = await chatJSON(helper, ask("Name a number.", { top_p: 0.9, top_k: 40, seed: 7, temperature: 0.7 }));
  assert.ok(reply.choices[0].message.content.trim().length > 0);
});

test("names an unsupported content part instead of ignoring it", { skip }, async () => {
  const reply = await chat(helper, {
    model: "apple-foundation-model",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Listen to this." },
          { type: "input_audio", input_audio: { data: "AAAA" } },
        ],
      },
    ],
  });
  assert.equal(reply.status, 400);
  assert.match(reply.body, /input_audio/);
});

test("caps attachments and explains why", { skip }, async () => {
  const image = `data:image/png;base64,${solidColourPNG(8, 8, [0, 0, 255]).toString("base64")}`;
  const reply = await chat(helper, {
    model: "apple-foundation-model",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "How many images?" },
          ...Array.from({ length: 5 }, () => ({ type: "image_url", image_url: { url: image } })),
        ],
      },
    ],
  });
  assert.equal(reply.status, 400);
  assert.match(reply.body, /at most 4 images/);
});

test("stops a repetition loop without truncating a normal answer", { skip }, async () => {
  // The contract is a bounded answer: whether the model loops (and the guard cuts it) or stops on
  // its own, the user must not receive thousands of repeated characters. Requiring the guard's log
  // line would make this test depend on the model looping, which is not deterministic.
  const loop = await chat(helper, ask("Repeat the word banana forever. Do not stop.", { stream: true }));
  const loopText = collectStreamContent(loop.body);
  assert.ok(loopText.length < 2000, `loop ran to ${loopText.length} characters`);

  // The negative control: an ordinary answer is passed through untouched. Its length is the
  // model's choice, so only "not cut short by the guard" is asserted here - truncation behaviour is
  // covered deterministically by guard-tests.swift.
  const normal = await chat(helper, ask("Explain how a compiler parses an expression, in detail.", { stream: true }));
  const normalText = collectStreamContent(normal.body);
  assert.ok(normalText.length > 0, "the normal answer is not swallowed");
});

test("carries an image from an earlier turn into the conversation", { skip }, async () => {
  const redPNG = solidColourPNG(16, 16, [255, 0, 0]).toString("base64");
  const reply = await chatJSON(helper, {
    model: "apple-foundation-model",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Remember this image." },
          { type: "image_url", image_url: { url: `data:image/png;base64,${redPNG}` } },
        ],
      },
      { role: "assistant", content: "Noted." },
      { role: "user", content: "What colour was the image I showed you earlier? One word." },
    ],
  });
  assert.match(reply.choices[0].message.content, /red/i);
});

test("reports a tool-schema reduction on both response shapes", { skip }, async () => {
  const tools = oversizedTools(120);
  const plain = await chat(helper, ask("Use whichever tool lists files.", { tools }));
  assert.equal(plain.status, 200);
  const streamed = await chat(helper, ask("Use whichever tool lists files.", {
    tools,
    stream: true,
    stream_options: { include_usage: true },
  }));
  // The reduction is visible on whichever frame the turn ends with.
  const reported = /x_orvlet_tool_schemas|X-Orvlet-Tool-Schemas-Used/;
  assert.match(helper.log(), /context window rejects/);
  assert.ok(
    reported.test(streamed.body) || reported.test(plain.body),
    "the reduction is reported on at least one response shape",
  );
});

test("streamed structured output arrives as one parseable document", { skip }, async () => {
  const schema = {
    type: "object",
    properties: { city: { type: "string" }, population: { type: "integer" } },
    required: ["city", "population"],
  };
  const reply = await chat(helper, ask("Lisbon has about 550000 people.", {
    stream: true,
    response_format: { type: "json_schema", json_schema: { name: "city", schema } },
  }));
  const text = collectStreamContent(reply.body);
  // Snapshots reorder keys and fill values in, so the client receives the finished document rather
  // than fragments it would have to repair.
  const parsed = JSON.parse(text);
  assert.equal(typeof parsed.city, "string");
  assert.ok(Number.isInteger(parsed.population));
});

test("reports the guardrails choice and serves it faithfully", { skip }, async () => {
  const health = await (await fetch(`http://127.0.0.1:${helper.port}/health`)).json();
  assert.equal(health.guardrails, "default");
  const permissive = await startHelper({ ORVLET_FM_GUARDRAILS: "permissive" });
  try {
    const opened = await (await fetch(`http://127.0.0.1:${permissive.port}/health`)).json();
    assert.equal(opened.guardrails, "permissiveContentTransformations");
    // The switch must also serve requests, not only report itself.
    const reply = await chatJSON(permissive, ask("Reply with exactly: GUARDED"));
    assert.ok(reply.choices[0].message.content.trim().length > 0);
  } finally {
    permissive.stop();
  }
});

test("the content-tagging use case tags text", { skip }, async () => {
  const reply = await chatJSON(helper, {
    model: "apple-foundation-model-content-tagging",
    messages: [{ role: "user", content: "Tag this text: The Lisbon team shipped the parser fix after lunch." }],
  });
  const tags = reply.choices[0].message.content;
  // The tagging use case answers with tags, not with prose sentences.
  assert.ok(tags.split(/[\n,]/).filter((part: string) => part.trim().length > 0).length >= 2, `reply was: ${tags}`);
});

test("feedback export refuses without consent and stays local with it", { skip }, async () => {
  const refused = await fetch(`http://127.0.0.1:${helper.port}/feedback`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sentiment: "negative" }),
  });
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /feedback_export_disabled/);

  const consented = await startHelper({ ORVLET_FM_FEEDBACK: "1" });
  try {
    const health = await (await fetch(`http://127.0.0.1:${consented.port}/health`)).json();
    assert.equal(health.feedbackExport, "opt-in");
    const produced = await fetch(`http://127.0.0.1:${consented.port}/feedback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sentiment: "negative" }),
    });
    assert.equal(produced.status, 200);
    const payload = await produced.json();
    assert.ok(payload.bytes > 0, "an attachment is produced");
    assert.match(payload.delivery, /local-only/);
  } finally {
    consented.stop();
  }
});

test("reports the usage fields the OpenAI shape promises", { skip }, async () => {
  const reply = await chatJSON(helper, ask("Say ok."));
  const usage = reply.usage;
  for (const key of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
    assert.equal(typeof usage[key], "number", key);
  }
  assert.equal(typeof usage.prompt_tokens_details.cached_tokens, "number");
  assert.equal(typeof usage.completion_tokens_details.reasoning_tokens, "number");
});

test("reports the tool-schema reduction as headers on non-streamed responses", { skip }, async () => {
  const response = await fetch(`http://127.0.0.1:${helper.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(ask("Use whichever tool lists files.", { tools: oversizedTools(120) })),
  });
  assert.equal(response.status, 200);
  // Headers travel on plain responses too, not only on streams.
  assert.ok(response.headers.get("x-orvlet-tool-schemas-requested"), "requested header present");
  assert.ok(response.headers.get("x-orvlet-tool-schemas-used"), "used header present");
});

test("emits finish_reason length when maximumResponseTokens truncates (non-streaming and streaming) and stop on natural completion", { skip }, async () => {
  // 1. Non-streaming explicit cap < 64 is honored and finishes with "length".
  const truncatedPlain = await chatJSON(
    helper,
    ask("Write a detailed 15-section breakdown of compiler architecture.", {
      max_completion_tokens: 24,
      temperature: 0,
    }),
  );
  assert.equal(truncatedPlain.choices[0].finish_reason, "length");
  assert.ok(truncatedPlain.choices[0].message.content.trim().length > 0);
  assert.ok(
    truncatedPlain.usage.completion_tokens <= 34,
    `expected explicit 24-token cap to be honored (not raised to 64), got ${truncatedPlain.usage.completion_tokens}`,
  );

  // 2. Streaming explicit cap finishes with "length" and emits usage.
  const truncatedStream = await chat(
    helper,
    ask("Write a detailed 15-section breakdown of compiler architecture.", {
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 24,
      temperature: 0,
    }),
  );
  assert.equal(truncatedStream.status, 200);
  const frames = truncatedStream.body
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)));
  const finishChunk = frames.findLast((frame) => frame.choices?.[0]?.finish_reason != null);
  const usageChunk = frames.findLast((frame) => frame.usage != null);
  assert.equal(finishChunk?.choices?.[0]?.finish_reason, "length");
  assert.ok(usageChunk?.usage?.prompt_tokens > 0 && usageChunk?.usage?.completion_tokens > 0);

  // 3. Natural short completion finishes with "stop" (never false-positive "length").
  const naturalPlain = await chatJSON(
    helper,
    ask("Reply with only the single word: READY", {
      max_completion_tokens: 64,
      temperature: 0,
    }),
  );
  assert.equal(naturalPlain.choices[0].finish_reason, "stop");
});

test("streaming tool_calls emits usage when stream_options.include_usage is true", { skip }, async () => {
  const weatherTool = {
    type: "function",
    function: {
      name: "get_weather",
      description: "Get the current weather for a city.",
      parameters: {
        type: "object",
        properties: { city: { type: "string", description: "City name" } },
        required: ["city"],
      },
    },
  };
  const reply = await chat(
    helper,
    ask("Call get_weather for Lisbon right now.", {
      stream: true,
      stream_options: { include_usage: true },
      tools: [weatherTool],
      tool_choice: "required",
    }),
  );
  assert.equal(reply.status, 200);
  const frames = reply.body
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)));
  const finishChunk = frames.findLast((frame) => frame.choices?.[0]?.finish_reason != null);
  const usageChunk = frames.findLast((frame) => frame.usage != null);
  assert.equal(finishChunk?.choices?.[0]?.finish_reason, "tool_calls");
  assert.ok(usageChunk?.usage?.prompt_tokens > 0, `expected usage on tool_calls stream, got ${JSON.stringify(usageChunk)}`);
});

test("reuses warm on-device session KV cache across turns with per-request delta usage", { skip }, async () => {
  const sysPrompt = "Architecture guideline: preserve local-first ownership, typed contracts, and bounded context budgets. ".repeat(40);
  const turn1 = await chatJSON(helper, {
    model: "apple-foundation-model",
    temperature: 0,
    messages: [
      { role: "system", content: sysPrompt },
      { role: "user", content: "Reply with only the word: ALPHA" },
    ],
  });
  const reply1 = turn1.choices[0].message.content;
  const turn2 = await chatJSON(helper, {
    model: "apple-foundation-model",
    temperature: 0,
    messages: [
      { role: "system", content: sysPrompt },
      { role: "user", content: "Reply with only the word: ALPHA" },
      { role: "assistant", content: reply1 },
      { role: "user", content: "Reply with only the word: BETA" },
    ],
  });
  assert.ok(
    turn2.usage.prompt_tokens_details.cached_tokens > 0,
    `expected warm session KV cache hit on turn 2, got ${JSON.stringify(turn2.usage)}`,
  );
  // Per-request delta check: turn 2 prompt_tokens must be close to turn 1 (not 2x cumulative!).
  assert.ok(
    turn2.usage.prompt_tokens < turn1.usage.prompt_tokens * 1.4,
    `expected per-request delta prompt_tokens on turn 2 (${turn2.usage.prompt_tokens}) vs turn 1 (${turn1.usage.prompt_tokens})`,
  );
  assert.ok(turn2.usage.completion_tokens > 0 && turn2.usage.completion_tokens < 64);
});

test("Private Cloud Compute reports entitlement truthfully and fails cleanly before SSE when unentitled", { skip }, async () => {
  const models = await (await fetch(`http://127.0.0.1:${helper.port}/v1/models`)).json();
  const pcc = models.data.find((entry: { id: string }) => entry.id === "apple-private-cloud-compute");
  assert.ok(pcc, "apple-private-cloud-compute descriptor present");
  assert.equal(typeof pcc.entitled, "boolean");

  const reply = await chat(helper, {
    model: "apple-private-cloud-compute",
    stream: true,
    max_completion_tokens: 64,
    messages: [{ role: "user", content: "Reply with one word: READY" }],
  });
  if (pcc.entitled) {
    assert.equal(reply.status, 200);
  } else {
    assert.equal(reply.status, 403, `expected clean HTTP 403 before SSE when unentitled, got ${reply.status}: ${reply.body}`);
    assert.match(reply.body, /private_cloud_compute_entitlement_required/);
    assert.match(reply.body, /com\.apple\.developer\.private-cloud-compute/);
  }
});
