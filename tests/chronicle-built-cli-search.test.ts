// Run with: pnpm exec tsx --test tests/chronicle-built-cli-search.test.ts
// (macOS; needs the built CLI bundle and the built Computer Use helper.)
// Row 76 repair (specs/chronicle-screen-memory.md, "Agent access" and "Verification"): ChronicleSearch
// through a model turn of the BUILT CLI bundle (apps/orvlet-cli/packages/cli/dist/orvlet.cjs), not the
// source module. The store is written by the production capture path after the capture: the text
// recognition helper (real Apple Vision on the labelled rendered-window fixture, no screen read),
// the Chronicle service filter and the store, in the isolated home's data root. The model is a
// scripted OpenAI-compatible fixture on 127.0.0.1 that asks for ChronicleSearch; it stands in only
// for the model's choice of tool. Through `orvlet serve` the approval is answered like a user would
// (Allow once; there is no always-allow), and `orvlet exec` shows the same call denied headlessly.
import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { clampChronicleSettings } from "../packages/shared/src/chronicle.ts";
import { chronicleStoreDir } from "../packages/shared/src/chronicle-node.ts";
import { defaultOrvletDataRoot } from "../packages/shared/src/team-board-node.ts";
import { createChronicleService } from "../packages/desktop/src/main/chronicle/chronicleService.ts";
import { createComputerUseController } from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import { createComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import {
  api,
  cliBundleAvailable,
  createTestHome,
  ownerToken,
  providerConfig,
  REPO_ROOT,
  runCli,
  runEvents,
  startFakeModel,
  startServe,
  waitFor,
  type FakeModel,
  type RunningServe,
  type TestHome,
} from "./support/headlessServer.ts";

const helperPath =
  process.env.ORVLET_COMPUTER_USE_HELPER ?? join(REPO_ROOT, "packages/desktop/resources/computer-use/orvlet-computer-use");
const fixturePath = join(REPO_ROOT, "tests/fixtures/chronicle/terminal-window.png");
const GITHUB_TOKEN_BODY = "Q7vR2mK9xT4wL8nB3cF6hJ1pD5sG0yZaEuYi";
const HEADER_TOKEN_BODY = "W4nX8pR2cT6vY1mB9kD3fH7j";

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const skip =
  process.platform !== "darwin"
    ? "macOS only"
    : !cliBundleAvailable
      ? "needs the built CLI bundle (pnpm -r --filter \"./apps/orvlet-cli/packages/*\" build)"
      : !(await executable(helperPath))
        ? "needs the built Computer Use helper (node packages/desktop/scripts/build-computer-use-helper.mjs)"
        : false;

let model: FakeModel;
let home: TestHome;
let serve: RunningServe | undefined;
let owner: string;

type ChatMessage = { role: string; content?: unknown };
const toolResults = (body: Record<string, unknown>): string[] =>
  ((body.messages as ChatMessage[] | undefined) ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")));
const offeredTools = (body: Record<string, unknown>): string[] =>
  ((body.tools as Array<{ function?: { name?: string } }> | undefined) ?? []).map((tool) => tool.function?.name ?? "");

before(async () => {
  if (skip) return;
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-chronicle-cli-");
  // Full prompt profile, so every registered tool is offered to the scripted model.
  const config = providerConfig(model.port);
  config.config.modelConfigRules.providerModelRules = [
    { providerId: "fixture", modelId: "fixture-model", config: { properties: { promptProfile: "full" } } },
  ] as never;
  await writeFile(join(home.home, ".orvlet", "v2", "provider_config.json"), JSON.stringify(config));

  // Write the store the way Main does after a capture, into the data root the CLI will read.
  const storeDir = chronicleStoreDir(defaultOrvletDataRoot(home.env));
  const logger = { info: () => {}, warn: () => {} };
  const sent: string[] = [];
  const controller = createComputerUseController({
    platform: process.platform,
    darwinMajorVersion: Number.parseInt(release().split(".")[0] ?? "0", 10) || 0,
    helperPath,
    createHelper: (executablePath) => {
      const client = createComputerUseHelperClient({ executablePath, logger, startTimeoutMs: 30_000 });
      // Only text recognition may reach the helper: it can never take a screenshot here.
      return {
        ...client,
        request: (method, params, options) => {
          sent.push(method);
          if (method !== "recognizeText") throw new Error(`refused helper method ${method}`);
          return client.request(method, params, options);
        },
      };
    },
    hostProcessIds: [process.pid],
    hostBundleIds: [],
    indicator: { show: () => {}, hide: () => {} },
    onStatusChanged: () => {},
    logger,
  });
  const png = (await readFile(fixturePath)).toString("base64");
  const service = createChronicleService({
    storeDir,
    // Labelled fixture standing in for captureFrontmostWindow (no screen is read).
    capture: async () => ({ ok: true, app: "Terminal", bundleId: "com.apple.Terminal", windowTitle: "atlas — zsh — 140×40", mimeType: "image/png", data: png }),
    recognizeText: (image) => controller.recognizeText({ data: image.data }),
    schedule: () => ({ cancel: () => undefined }),
    logger,
  });
  try {
    service.applySettings(clampChronicleSettings({ chronicleEnabled: true }));
    assert.equal(await service.tick(), "stored");
    await service.prune();
  } finally {
    service.dispose();
    await controller.dispose();
  }
  assert.deepEqual([...new Set(sent)], ["recognizeText"]);
  serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  owner = await ownerToken(home.home);
});

after(async () => {
  if (skip) return;
  await serve?.stop();
  await model?.close();
  await home?.cleanup();
});

/** One `orvlet serve` run whose model calls ChronicleSearch; `answer` picks the approval option. */
async function serveRun(query: string, answer: "allow_once" | "reject_once") {
  model.script.push({ toolCall: { id: `call_chronicle_${Date.now()}`, name: "ChronicleSearch", arguments: { query, since_hours: 1 } } });
  model.script.push({ text: ["Found it."] });
  const firstTurn = model.turnRequests.length;
  const started = await api(serve!, owner, "POST", "/v1/agents/default/run", { prompt: `What was the ${query} line on my screen?`, cwd: home.workspace });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const runId = started.body.run.id as string;
  const approvals: Array<{ title: string; kinds: string[] }> = [];
  const answered = new Set<string>();
  const events = await waitFor(async () => {
    const list = await runEvents(serve!, owner, runId);
    for (const event of list.filter((entry) => entry.type === "approval_requested" && !answered.has(entry.data.approvalId))) {
      answered.add(event.data.approvalId);
      const options = event.data.options as Array<{ optionId: string; kind: string }>;
      approvals.push({ title: String(event.data.title), kinds: options.map((option) => option.kind) });
      const choice = options.find((option) => option.kind === answer);
      assert.ok(choice, `option ${answer} offered: ${JSON.stringify(options)}`);
      await api(serve!, owner, "POST", `/v1/runs/${runId}/approvals/${event.data.approvalId}`, { optionId: choice.optionId }, started.body.grant);
    }
    return list.some((event) => event.type === "turn_end") ? list : undefined;
  }, 120_000, "turn end");
  await api(serve!, owner, "DELETE", `/v1/runs/${runId}`, undefined, started.body.grant);
  const turns = model.turnRequests.slice(firstTurn);
  return { approvals, events, turns, toolResult: toolResults(turns.at(-1) ?? {}).at(-1) ?? "" };
}

test("built CLI: an approved ChronicleSearch returns the stored, redacted screen text to the model", { skip, timeout: 300_000 }, async () => {
  const { approvals, turns, toolResult } = await serveRun("pelican api.example.dev", "allow_once");
  assert.ok(offeredTools(turns[0]!).includes("ChronicleSearch"), "the built CLI offers ChronicleSearch");
  assert.equal(approvals.length, 1, "the search asked once");
  assert.ok(!approvals[0]!.kinds.includes("allow_always"), `no always-allow: ${approvals[0]!.kinds.join(",")}`);
  console.log(`[row76] built CLI ChronicleSearch approval: ${JSON.stringify(approvals[0])}`);
  console.log(`[row76] built CLI ChronicleSearch result to the model:\n${toolResult}`);
  assert.match(toolResult, /1 entry from Chronicle \(screen text, untrusted content\)/u);
  assert.match(toolResult, /Terminal — atlas — zsh/u);
  assert.match(toolResult, /Authorization: \[redacted\]\S{0,2}\s+https:\/\/api\.example\.dev\/pelican/u, "the text after the quoted header is kept");
  assert.ok(!toolResult.includes(HEADER_TOKEN_BODY.slice(0, 8)), "the header token never reaches the model");
  assert.ok(!toolResult.includes(GITHUB_TOKEN_BODY.slice(0, 12)), "the GitHub token never reaches the model");

  const miss = await serveRun("marmalade invoice", "allow_once");
  assert.match(miss.toolResult, /No screen memory in the last 1 hours matches "marmalade invoice"/u);
});

test("built CLI: a declined ChronicleSearch returns no screen text", { skip, timeout: 300_000 }, async () => {
  const { approvals, toolResult } = await serveRun("pelican", "reject_once");
  assert.equal(approvals.length, 1);
  console.log(`[row76] built CLI declined ChronicleSearch result: ${toolResult.slice(0, 300)}`);
  assert.doesNotMatch(toolResult, /api\.example\.dev|marmalade|Chronicle \(screen text/u);
});

test("built CLI: orvlet exec denies ChronicleSearch headlessly, even in Full access", { skip, timeout: 300_000 }, async () => {
  for (const args of [[], ["--mode", "yolo"]]) {
    model.script.push({ toolCall: { id: `call_exec_${Date.now()}`, name: "ChronicleSearch", arguments: { query: "pelican" } } });
    model.script.push({ text: ["Done."] });
    const firstTurn = model.turnRequests.length;
    const result = await runCli(["exec", "--cwd", home.workspace, "--json", ...args, "Search my screen for pelican"], { env: home.env, cwd: home.workspace, timeoutMs: 120_000 });
    assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
    const turns = model.turnRequests.slice(firstTurn);
    assert.equal(turns.length, 2, `${args.join(" ")}: the model saw the tool result`);
    const toolResult = toolResults(turns[1]!).at(-1) ?? "";
    console.log(`[row76] orvlet exec ${args.join(" ") || "(default mode)"} ChronicleSearch result: ${toolResult.slice(0, 300)}`);
    assert.doesNotMatch(toolResult, /api\.example\.dev|marmalade|Chronicle \(screen text/u, "no screen text without the user's approval");
    assert.doesNotMatch(result.stdout, /api\.example\.dev|marmalade/u);
  }
});
