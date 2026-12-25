// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/provider-parallel-limit-row626.test.ts
// Row 626 (specs/ollama-server-limits-row-626.md, "Concurrency cap for provider requests";
// specs/local-model-agent-aids.md, "Parallel request slots"): through the built `orvlet exec`,
// a provider with Parallel requests 2 (the value Read from server fills from an Ollama started with
// OLLAMA_NUM_PARALLEL=2) never has more than two subagent model requests open at its server, while
// four background agents all finish. The same run without the limit opens more than two at once,
// so the cap, not the scenario, is what holds the requests back.
// Needs the CLI bundle built. Nothing reaches the network: the server is a scripted model on 127.0.0.1.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

type ChatMessage = { role: string; content?: unknown };
const messagesOf = (body: Record<string, unknown>) => (body.messages as ChatMessage[] | undefined) ?? [];
const toolResults = (body: Record<string, unknown>) =>
  messagesOf(body)
    .filter((message) => message.role === "tool")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")));

const LEAD_PROMPT = "Start four helpers";
const CHILDREN = ["HELPER-A-61f2", "HELPER-B-61f2", "HELPER-C-61f2", "HELPER-D-61f2"];
const HOLD_MS = 1_200;

async function runScenario(maxParallelRequests: number | undefined) {
  let inFlight = 0;
  let maxInFlight = 0;
  const finished = new Set<string>();
  const agentIds: string[] = [];
  const model = await startFakeModel(async (body) => {
    const sent = JSON.stringify(messagesOf(body));
    const child = sent.includes(LEAD_PROMPT) ? undefined : CHILDREN.find((marker) => sent.includes(marker));
    if (child) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // Keep this request open, as a busy local server would.
      await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
      inFlight -= 1;
      finished.add(child);
      return { text: `${child} finished.` };
    }
    const results = toolResults(body);
    if (results.length < CHILDREN.length) {
      if (results.length > 0) agentIds.push(/agentId: (agent_[\w-]+)/u.exec(results.at(-1)!)?.[1] ?? "");
      const marker = CHILDREN[results.length]!;
      return {
        toolCall: {
          name: "Agent",
          arguments: {
            description: `Helper ${results.length + 1}`,
            prompt: `${marker}: say that you finished.`,
            subagent_type: "general-purpose",
            run_in_background: true,
          },
        },
      };
    }
    if (results.length === CHILDREN.length) agentIds.push(/agentId: (agent_[\w-]+)/u.exec(results.at(-1)!)?.[1] ?? "");
    const waited = results.length - CHILDREN.length;
    if (waited < CHILDREN.length) {
      return { toolCall: { name: "TaskOutput", arguments: { task_id: agentIds[waited], block: true, timeout: 60_000 } } };
    }
    return { text: "All helpers finished." };
  });
  const home = await createIsolatedHome(model.port, { contextWindow: 200_000, promptProfile: "full" });
  try {
    if (maxParallelRequests !== undefined) {
      const path = home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!;
      const stored = JSON.parse(await readFile(path, "utf8")) as {
        config: { providerConfigRules: { providerRules: Array<{ config: { api: Record<string, unknown> } }> } };
      };
      stored.config.providerConfigRules.providerRules[0]!.config.api.maxParallelRequests = maxParallelRequests;
      await writeFile(path, JSON.stringify(stored));
    }
    const result = await runCli(["exec", "--cwd", home.workspace, "--mode", "yolo", LEAD_PROMPT], {
      env: home.env,
      cwd: home.workspace,
      timeoutMs: 120_000,
    });
    return { result, maxInFlight, finished, agentIds };
  } finally {
    await model.close();
    await home.cleanup();
  }
}

test("a provider's Parallel requests limit caps its open subagent requests; all helpers still finish", { timeout: 300_000 }, async (t) => {
  const limited = await runScenario(2);
  t.diagnostic(`with Parallel requests 2: at most ${limited.maxInFlight} subagent requests open at once`);
  assert.equal(limited.result.code, 0, limited.result.stderr);
  assert.match(limited.result.stdout, /All helpers finished\./u);
  assert.equal(limited.agentIds.filter(Boolean).length, CHILDREN.length, "four background agents were started");
  assert.deepEqual([...limited.finished].sort(), [...CHILDREN].sort(), "every helper reached the server and finished");
  assert.equal(limited.maxInFlight, 2, "never more than the limit at the server, and the limit is used");

  const unlimited = await runScenario(undefined);
  t.diagnostic(`without a limit: at most ${unlimited.maxInFlight} subagent requests open at once`);
  assert.equal(unlimited.result.code, 0, unlimited.result.stderr);
  assert.deepEqual([...unlimited.finished].sort(), [...CHILDREN].sort());
  assert.ok(unlimited.maxInFlight > 2, `without the limit more requests are open at once (${unlimited.maxInFlight})`);
});
