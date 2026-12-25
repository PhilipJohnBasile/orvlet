// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/typed-decision-real-provider.test.ts
// Typed decisions against REAL local providers (specs/typed-decisions.md, ledger row 1360). Each leg
// is gated on an environment variable naming the port of a real OpenAI-compatible server on
// 127.0.0.1 (for example a `llama-server` started by the operator); without it the leg skips, so
// the default suite stays hermetic. A recording loopback proxy sits between the ACP agent and the
// real server so the raw request/response of every decision can be asserted (and, when
// ORVLET_REAL_DECISION_RECEIPT_DIR is set, written out as a receipt). The scripted-server suites in
// typed-decision-acp.test.ts cover the same clauses deterministically; this file proves them with
// real model output through differently configured providers, with the identical caller prompt.
//
// Legs: A = instruction only (no structured output), B = JSON-schema constrained,
// VISION = constrained with image context, REFUSAL = a weak unconstrained model whose reply must
// either validate against the option set or fail as invalid_reply after exactly one request.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient } from "./acp-harness.ts";

// A 64x64 solid red PNG (Pillow-generated, 152 bytes; pixel (10,10) is (255,0,0)).
const RED_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAX0lEQVR4nO3PQQ0AIBDAMMC/50MEj4ZkVbDtWX87OuBVA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA1oDWgNaA9oFUoUBf3Xr7AgAAAAASUVORK5CYII=";

// The one question every text leg asks verbatim: switching providers needs no caller change.
const QUESTION =
  "/decide A van's tank holds 40 litres of fuel. The planned trip needs 55 litres. Should the driver refuel before leaving? -- refuel | drive on";
const OPTIONS = ["refuel", "drive on"];

interface Exchange {
  url: string;
  requestBody: string;
  responseStatus: number | undefined;
  responseBody: string;
}

/** A loopback proxy that forwards to the real server untouched and records every exchange. */
async function startRecordingProxy(realPort: number): Promise<{ port: number; exchanges: Exchange[]; close(): Promise<void> }> {
  const exchanges: Exchange[] = [];
  const server: Server = createServer((incoming: IncomingMessage, outgoing: ServerResponse) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const body = Buffer.concat(chunks);
      const exchange: Exchange = { url: String(incoming.url), requestBody: body.toString("utf8"), responseStatus: undefined, responseBody: "" };
      exchanges.push(exchange);
      const upstream = httpRequest(
        { host: "127.0.0.1", port: realPort, path: incoming.url, method: incoming.method, headers: { ...incoming.headers, host: `127.0.0.1:${realPort}` } },
        (reply) => {
          exchange.responseStatus = reply.statusCode;
          outgoing.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.on("data", (chunk: Buffer) => {
            exchange.responseBody += chunk.toString("utf8");
            outgoing.write(chunk);
          });
          reply.on("end", () => outgoing.end());
        },
      );
      upstream.on("error", (error) => {
        exchange.responseBody = String(error);
        if (!outgoing.headersSent) outgoing.writeHead(502);
        outgoing.end(String(error));
      });
      upstream.end(body);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as { port: number }).port,
    exchanges,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

/** The assistant's reply text of a recorded exchange (streamed deltas or one JSON completion). */
function replyText(exchange: Exchange): string {
  const body = exchange.responseBody.trim();
  if (!body.startsWith("data:")) {
    const parsed = JSON.parse(body) as { choices?: { message?: { content?: string } }[] };
    return parsed.choices?.[0]?.message?.content ?? "";
  }
  let text = "";
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
    const parsed = JSON.parse(line.slice(5)) as { choices?: { delta?: { content?: string } }[] };
    text += parsed.choices?.[0]?.delta?.content ?? "";
  }
  return text;
}

function decisionExchanges(exchanges: Exchange[]): Exchange[] {
  return exchanges.filter((exchange) => {
    if (!exchange.url.includes("/chat/completions")) return false;
    const body = JSON.parse(exchange.requestBody || "{}") as { messages?: { role: string; content: unknown }[] };
    return (body.messages ?? []).some(
      (message) => message.role === "system" && String(message.content).startsWith("You make one decision."),
    );
  });
}

interface Leg {
  name: string;
  envPort: string | undefined;
  modelProperties?: Record<string, unknown>;
  prompt: Record<string, unknown>[];
  /** The closed set as JSON values; the decided text is compared in its printed form. */
  options: unknown[];
  /** The ground-truth choice; omitted for the refusal leg, where either outcome must stay exact. */
  expected?: string;
  constrained: boolean;
}

async function runLeg(leg: Leg): Promise<void> {
  const realPort = Number(leg.envPort);
  const proxy = await startRecordingProxy(realPort);
  const home = await createAcpHome(proxy.port, undefined, {
    ...(leg.modelProperties ? { modelProperties: leg.modelProperties } : {}),
  });
  const client = new FakeAcpClient();
  const agent = runOrvletAcpAgent({
    env: home.env,
    input: client.input,
    output: client.output,
    stderr: { write: () => true } as never,
    version: "test",
  });
  try {
    const initialized = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    assert.equal(initialized.error, undefined, JSON.stringify(initialized.error));
    const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    assert.equal(created.error, undefined, JSON.stringify(created.error));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    const response = await client.call("session/prompt", { sessionId, prompt: leg.prompt });
    assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
    const text = () =>
      client
        .updates(sessionId)
        .filter((update) => update.sessionUpdate === "agent_message_chunk")
        .map((update) => (update.content as { text?: string }).text ?? "")
        .join("");
    await client.waitFor(() => /Decision (on|failed)/u.test(text()));
    const agentText = text();

    const decisions = decisionExchanges(proxy.exchanges);
    assert.equal(decisions.length, 1, `exactly one decision request (no hidden retry); agent said: ${agentText}`);
    const requestBody = JSON.parse(decisions[0]!.requestBody) as Record<string, unknown>;
    if (leg.constrained) {
      const format = requestBody.response_format as { type?: string; json_schema?: { schema?: { properties?: unknown } } } | undefined;
      assert.equal(format?.type, "json_schema", "the provider is asked to enforce the answer schema");
      assert.deepEqual(format!.json_schema!.schema!.properties, { answer: { enum: leg.options } });
    } else {
      assert.equal(requestBody.response_format, undefined, "instruction only for a model without structured output");
    }
    const rawReply = replyText(decisions[0]!);

    const decided = /Decision on ".*": (.+) \(fixture\/fixture-model\)/u.exec(agentText);
    const printedOptions = leg.options.map((option) => (typeof option === "string" ? option : JSON.stringify(option)));
    if (leg.expected !== undefined) {
      assert.ok(decided, `expected a decision, agent said: ${agentText}; raw reply: ${rawReply}`);
      assert.ok(printedOptions.includes(decided[1]!), `the choice is one of the options, got: ${decided[1]}`);
      assert.equal(decided[1], leg.expected, `raw reply: ${rawReply}`);
      // Independent of Orvlet's own parser: the raw provider reply is one {"answer": …} object
      // whose value is in the closed set (think blocks and one code fence aside, per the spec).
      const cleaned = rawReply.replace(/<think>[\s\S]*?<\/think>/giu, "").trim().replace(/^```(?:json)?\s*\n?/iu, "").replace(/\n?```$/u, "");
      const parsed = JSON.parse(cleaned) as Record<string, unknown>;
      assert.deepEqual(Object.keys(parsed), ["answer"], `raw reply: ${rawReply}`);
      assert.ok(leg.options.includes(parsed.answer as string), `raw answer is in the option set: ${rawReply}`);
    } else {
      // Refusal leg: whatever the weak model did, Orvlet either decided with an in-set choice or
      // refused the reply (invalid_reply). It never coerces an out-of-set answer into a decision.
      if (decided) {
        assert.ok(printedOptions.includes(decided[1]!), `a decided choice is always in the set, got: ${decided[1]}`);
      } else {
        assert.match(agentText, /Decision failed: (The model did not answer with a JSON object|The answer is not one of the options|The answer object must have exactly one key)/u, `agent said: ${agentText}`);
      }
    }

    const receiptDir = process.env.ORVLET_REAL_DECISION_RECEIPT_DIR;
    if (receiptDir) {
      await mkdir(receiptDir, { recursive: true });
      await writeFile(
        join(receiptDir, `${leg.name}.json`),
        JSON.stringify(
          {
            leg: leg.name,
            realPort,
            modelProperties: leg.modelProperties ?? null,
            prompt: leg.prompt.map((block) => (block.type === "image" ? { ...block, data: `<base64 png, ${String(block.data).length} chars>` } : block)),
            agentText,
            decisionRequest: JSON.parse(decisions[0]!.requestBody),
            decisionResponseStatus: decisions[0]!.responseStatus,
            decisionResponseRaw: decisions[0]!.responseBody,
            rawReply,
            totalExchanges: proxy.exchanges.length,
          },
          null,
          2,
        ),
      );
    }
  } finally {
    client.input.end();
    await agent;
    await proxy.close();
    await home.cleanup();
  }
}

test(
  "real provider A (instruction only): /decide validates against the closed set",
  { timeout: 300_000, skip: !process.env.ORVLET_REAL_DECISION_A_PORT },
  () =>
    runLeg({
      name: "provider-a-instruction-only",
      envPort: process.env.ORVLET_REAL_DECISION_A_PORT,
      prompt: [{ type: "text", text: QUESTION }],
      options: OPTIONS,
      expected: "refuel",
      constrained: false,
    }),
);

test(
  "real provider B (JSON-schema constrained): the identical /decide prompt, no caller change",
  { timeout: 300_000, skip: !process.env.ORVLET_REAL_DECISION_B_PORT },
  () =>
    runLeg({
      name: "provider-b-constrained",
      envPort: process.env.ORVLET_REAL_DECISION_B_PORT,
      modelProperties: { supportsJsonSchemaOutput: true },
      prompt: [{ type: "text", text: QUESTION }],
      options: OPTIONS,
      expected: "refuel",
      constrained: true,
    }),
);

test(
  "real vision provider: /decide with image context picks the color in the image",
  { timeout: 300_000, skip: !process.env.ORVLET_REAL_DECISION_VISION_PORT },
  () =>
    runLeg({
      name: "provider-vision-image",
      envPort: process.env.ORVLET_REAL_DECISION_VISION_PORT,
      modelProperties: {
        supportsJsonSchemaOutput: true,
        inputFormat: { supportsText: true, supportsImage: true },
      },
      prompt: [
        { type: "text", text: "/decide What is the main color of the square in the image? -- red | blue | green" },
        { type: "image", mimeType: "image/png", data: RED_PNG },
      ],
      options: ["red", "blue", "green"],
      expected: "red",
      constrained: true,
    }),
);

test(
  "real weak provider: an unusable reply is refused, never coerced (exactly one request)",
  { timeout: 300_000, skip: !process.env.ORVLET_REAL_DECISION_REFUSAL_PORT },
  () =>
    // A yes/no (boolean) set: weak models often answer with the option number or the word
    // instead of the JSON boolean, which must be refused rather than coerced.
    runLeg({
      name: "provider-refusal",
      envPort: process.env.ORVLET_REAL_DECISION_REFUSAL_PORT,
      prompt: [{ type: "text", text: "/decide Is the sky blue on a clear day? -- yes/no" }],
      options: [true, false],
      constrained: false,
    }),
);
