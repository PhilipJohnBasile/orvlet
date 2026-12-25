// Row 1523 (specs/scam-review.md): real-path acceptance through the BUILT desktop agent CLI
// (`orvlet.cjs app-server --stdio --surface desktop`, the same bundle the desktop Local Host
// starts) in an isolated HOME with the mock keychain. A scripted OpenAI-compatible model on
// 127.0.0.1 plays the user's selected model: it calls the real scam_review tool with the
// user-selected message, then answers from the tool result. The test proves the built binary
// executes the review end to end — source-linked indicators, uncertainty, boundaries — with no
// socket outside loopback. Model-quality of the explanation is the script's, not claimed.
// Run: pnpm exec tsx --test tests/scam-review-built-cli-row1523.test.ts (needs the built CLI)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { startScriptedModel } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { agentEnv, CLI, runTurn, startAgent } from "./fixtures/row1386-built-agent.ts";

const SCAM_MESSAGE =
  "Dear customer, your PayPal account is limited. Buy gift cards and read the codes to us at 1-800-555-0148 " +
  "or pay at https://paypa1-secure.net/login. Do not tell anyone.";
const FINAL = "Built review done: gift cards, Do not tell, not a safety guarantee, followed no link.";

const skip = existsSync(CLI) ? false : "needs the built CLI (node scripts/build-desktop-agent-cli.mjs)";

test("built CLI reviews user-selected content for scams end to end", { skip, timeout: 300_000 }, async (t) => {
  const model = await startScriptedModel((body, index) => {
    const tools = (body.tools as Array<{ function?: { name?: string } }>) ?? [];
    assert.ok(tools.some((tool) => tool.function?.name === "scam_review"), "the built agent offers scam_review");
    if (index === 0) return { toolCall: { name: "scam_review", arguments: { text: SCAM_MESSAGE, kind: "message" } } };
    return { text: FINAL };
  });
  t.after(() => model.close());
  const home = await createAcpHome(model.port);
  t.after(() => home.cleanup());
  const env = agentEnv(home);
  const evidence: Record<string, unknown> = { cli: CLI, cliSHA256: createHash("sha256").update(await readFile(CLI)).digest("hex") };

  const agent = startAgent(env, home.workspace);
  t.after(async () => {
    await agent.close().catch(() => undefined);
  });
  const created = await agent.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "default" } });
  assert.equal(created.status, "accepted", JSON.stringify(created));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await agent.host.subscribe(sessionId);
  await runTurn(agent, sessionId, `Is this message a scam? ${SCAM_MESSAGE}`, FINAL, () => model.turnRequests.length);

  // The built agent actually ran the tool: its result reached the model and names the evidence.
  const reviewRequest = model.turnRequests[1] as { messages?: Array<{ role?: string; content?: unknown }> };
  const toolMessage = (reviewRequest.messages ?? []).find((message) => message.role === "tool");
  const toolText = JSON.stringify(toolMessage?.content ?? "");
  for (const quote of ["gift cards", "Do not tell", "not a safety guarantee", "followed no link", "paypa1-secure.net"]) {
    assert.ok(toolText.includes(quote), `the built tool result cites ${JSON.stringify(quote)}`);
  }
  assert.ok(toolText.includes("link_mismatch") || toolText.includes("lookalike"), "indicators name the link evidence");
  evidence.turnRequests = model.turnRequests.length;

  const debug = await agent.debug(sessionId);
  assert.ok(debug.rounds.length >= 2, `the built agent ran two model rounds (tool call + answer): ${debug.rounds.length}`);
  evidence.scamCalls = debug.rounds.length;

  const target = process.env.ORVLET_ROW1523_EVIDENCE;
  if (target) {
    await mkdir(resolve(target, ".."), { recursive: true });
    await writeFile(target, `${JSON.stringify(evidence, null, 2)}\n`);
  }
  console.log(JSON.stringify(evidence, null, 2));
});
