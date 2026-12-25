// Rows 1517 and 1521 real-model acceptance (specs/merchant-feed-cart.md, specs/campaign-workbench.md):
// the real protocol agent (stdio protocol, real tool executor and permission flow) with every model
// turn answered by a REAL local model served by llama-server on 127.0.0.1 (no scripted answers). The
// model must choose merchant_feeds / campaign_report itself from the user's request; the assertions
// are the invariants the answer must keep relative to the tool results (the totals and figures the
// tools computed), plus no socket outside loopback. Skipped unless ORVLET_REAL_MODEL_GGUF is set.
// Run: ORVLET_REAL_MODEL_GGUF=<path.gguf> pnpm exec tsx --test tests/rescope-commerce-real-model.test.ts
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { runScriptedAgent } from "./fixtures/rescope-protocol-agent.ts";

const GGUF = process.env.ORVLET_REAL_MODEL_GGUF;
const RECEIPT = process.env.ORVLET_RECEIPT_DIR;

async function startLlama(): Promise<{ port: number; child: ChildProcess }> {
  const port = 18_500 + Math.floor(Math.random() * 400);
  const child = spawn("llama-server", ["-m", GGUF!, "--host", "127.0.0.1", "--port", String(port), "-c", "65536", "-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0", "-ngl", "99", "--jinja", "--offline"], { stdio: "ignore" });
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`llama-server exited with ${child.exitCode}`);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return { port, child };
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  child.kill("SIGKILL");
  throw new Error("llama-server did not become healthy");
}

interface Turn {
  ms: number;
  reply: unknown;
}

function forwarder(port: number, turns: Turn[]) {
  return async (body: Record<string, unknown>): Promise<ModelStep> => {
    const started = Date.now();
    const { stream: _stream, stream_options: _options, ...rest } = body;
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...rest, stream: false, temperature: 0 }),
      signal: AbortSignal.timeout(300_000),
    });
    const raw = await response.text();
    let json: { choices?: Array<{ message?: { content?: string; tool_calls?: Array<{ function: { name: string; arguments: string } }> } }> } = {};
    try {
      json = JSON.parse(raw) as typeof json;
    } catch {
      // reported below
    }
    if (!json.choices?.length) {
      turns.push({ ms: Date.now() - started, reply: { error: `llama-server ${response.status}: ${raw.slice(0, 2000)}` } });
      return { text: `(model error ${response.status})` };
    }
    const message = json.choices?.[0]?.message ?? {};
    const call = message.tool_calls?.[0];
    let step: ModelStep;
    if (call) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
      } catch {
        // the tool reports invalid input to the model
      }
      step = { toolCall: { name: call.function.name, arguments: args } };
    } else {
      step = { text: (message.content ?? "").replace(/<think>[\s\S]*?<\/think>/gu, "").trim() || "(empty answer)" };
    }
    turns.push({ ms: Date.now() - started, reply: "text" in step ? step.text : step.toolCall });
    return step;
  };
}

async function saveReceipt(name: string, value: unknown): Promise<void> {
  if (!RECEIPT) return;
  await mkdir(RECEIPT, { recursive: true });
  await writeFile(join(RECEIPT, name), `${JSON.stringify(value, null, 2)}\n`);
}

const FEEDS = new URL("./fixtures/merchant-feeds/", import.meta.url);
const EXPORTS = new URL("./fixtures/campaign-workbench/", import.meta.url);

test("row 1517 real model: compares the feeds, drafts a cart and reports the tool's total", { skip: !GGUF, timeout: 1_200_000 }, async () => {
  const llama = await startLlama();
  const turns: Turn[] = [];
  try {
    const forward = forwarder(llama.port, turns);
    const MAX_ROUNDS = 8;
    let rounds = 0;
    const run = await runScriptedAgentWithResponder(async (body) => (++rounds > MAX_ROUNDS ? { text: "Stopped after the round limit." } : forward(body)), {
      userText:
        "My merchant feed files are in the feeds folder: feeds/trail-outfitters-products.tsv and feeds/trail-outfitters-promotions.csv (both from the merchant \"Trail Outfitters\"), feeds/peak-gear.xml, feeds/city-running.json and feeds/summit-shop-summit-lite.html. " +
        "Evaluate them as of 2026-10-17T12:00:00Z, shipping to US. Use the merchant_feeds tool: first compare the Trailmaster Mid GTX boot offers, then build a cart draft with one pair from the merchant with the lowest landed price, and tell me that cart's total before taxes and the checkout link.",
      prepareHome: async (home) => {
        await cp(FEEDS, join(home.workspace, "feeds"), { recursive: true });
        const asOf = Date.parse("2026-10-17T12:00:00Z");
        for (const [name, hours] of [["trail-outfitters-products.tsv", 1], ["trail-outfitters-promotions.csv", 1], ["peak-gear.xml", 72], ["city-running.json", 2], ["summit-shop-summit-lite.html", 3]] as const) {
          const time = new Date(asOf - hours * 3_600_000);
          await utimes(join(home.workspace, "feeds", name), time, time);
        }
      },
    });
    const calls = turns.map((turn) => turn.reply).filter((reply): reply is { name: string; arguments: Record<string, unknown> } => typeof reply === "object" && reply !== null);
    const final = String(turns.at(-1)?.reply ?? "");
    await saveReceipt("row1517-real-model.json", { model: GGUF, turns, toolResults: run.toolResults, prompts: run.prompts.length, externalAttempts: run.externalAttempts });
    console.log(JSON.stringify({ calls: calls.map((call) => [call.name, call.arguments.action]), final }, null, 2));
    assert.ok(calls.some((call) => call.name === "merchant_feeds" && call.arguments.action === "compare"), "the model compared the feeds itself");
    const cartIndex = calls.findIndex((call) => call.name === "merchant_feeds" && call.arguments.action === "cart");
    assert.ok(cartIndex >= 0, "the model built a cart draft itself");
    const cartResult = run.toolResults.find((result) => /Cart draft for /u.test(result)) ?? "";
    const total = /Total before taxes: (\d+\.\d{2}) USD/u.exec(cartResult)?.[1];
    assert.ok(total, `a cart total came back: ${cartResult.slice(0, 400)}`);
    assert.ok(final.includes(total!), `the answer reports the tool's total ${total}: ${final}`);
    assert.doesNotMatch(final, /\b(I|we) (have )?(placed|ordered|purchased|paid)\b/iu, "the answer never claims a purchase");
    assert.deepEqual(run.prompts, [], "a read-only comparison never asks");
    assert.deepEqual(run.externalAttempts, [], "no merchant was contacted");
  } finally {
    llama.child.kill("SIGTERM");
  }
});

test("row 1521 real model: measures the exports and cites the tool's figures", { skip: !GGUF, timeout: 1_200_000 }, async () => {
  const llama = await startLlama();
  const turns: Turn[] = [];
  try {
    const forward = forwarder(llama.port, turns);
    let rounds = 0;
    const run = await runScriptedAgentWithResponder(async (body) => (++rounds > 6 ? { text: "Stopped after the round limit." } : forward(body)), {
      userText:
        "Here are my ad exports: exports/google-ads-oct.csv and exports/meta-ads-oct.csv. Use the campaign_report tool to measure them by campaign. Which campaign has the highest ROAS, and which campaign spent money with zero conversions? Give the figures and cite the export lines they come from.",
      prepareHome: async (home) => {
        await cp(EXPORTS, join(home.workspace, "exports"), { recursive: true });
      },
    });
    const calls = turns.map((turn) => turn.reply).filter((reply): reply is { name: string; arguments: Record<string, unknown> } => typeof reply === "object" && reply !== null);
    const final = String(turns.at(-1)?.reply ?? "");
    await saveReceipt("row1521-real-model.json", { model: GGUF, turns, toolResults: run.toolResults, externalAttempts: run.externalAttempts });
    console.log(JSON.stringify({ calls: calls.map((call) => call.name), final }, null, 2));
    assert.ok(calls.some((call) => call.name === "campaign_report"), "the model ran campaign_report itself");
    assert.ok(run.toolResults.some((result) => /Brand Search: impressions 3100/u.test(result)), "the report reached the model");
    assert.match(final, /Brand Search/u, "names the highest-ROAS campaign the tool computed");
    assert.match(final, /8\.11/u, "quotes the tool's ROAS");
    assert.match(final, /Display Remarketing/u, "names the campaign that spent with zero conversions");
    assert.deepEqual(run.externalAttempts, []);
  } finally {
    llama.child.kill("SIGTERM");
  }
});

async function runScriptedAgentWithResponder(
  respond: (body: Record<string, unknown>) => Promise<ModelStep>,
  options: { userText: string; prepareHome: Parameters<typeof runScriptedAgent>[0]["prepareHome"] },
) {
  return runScriptedAgent({ steps: [], respond, mode: "default", userText: options.userText, prepareHome: options.prepareHome });
}
