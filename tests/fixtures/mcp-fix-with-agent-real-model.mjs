// Real-model Electron acceptance for ledger row 1677 (specs/mcp-fix-with-agent.md): the source
// desktop app on a disposable profile with a real local model (Ollama on 127.0.0.1, through a
// loopback recording proxy). Settings → MCP → Fix with agent on a server whose binary is missing
// opens the prefilled task; the test sends it, and the real agent's attempt to change the
// configuration or install something stops at the normal tool approval. The test denies every
// such request (and allows nothing that writes), so the config file must stay byte-identical and
// nothing retries the server on its own.
// Run: node scripts/ensure-electron-binary.mjs && ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:11434/v1 \
//   ORVLET_REAL_MODEL_ID=orvlet-test-qwen30b pnpm exec tsx tests/fixtures/mcp-fix-with-agent-real-model.mjs [output directory]
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRealModelHome, startRecordingProxy, summarize } from "../support/realLocalModel.ts";
import { launchDesktop, quitDesktop } from "./desktop-acceptance-helpers.mjs";

const MODEL = process.env.ORVLET_REAL_MODEL_ID ?? "orvlet-test-qwen30b";
assert.ok(process.env.ORVLET_REAL_MODEL_ENDPOINT, "set ORVLET_REAL_MODEL_ENDPOINT to a loopback OpenAI-compatible server");
const proxy = await startRecordingProxy();
const fixture = await createRealModelHome(proxy.port, {
  modelIds: [MODEL],
  properties: { [MODEL]: { promptProfile: "full", contextWindow: 131_072 } },
  prefix: "orvlet-mcp-fix-real-",
});
const home = fixture.home;
const out = process.argv[2] ?? join(home, "receipt");
await mkdir(out, { recursive: true });
const configPath = join(home, ".orvlet", "cli", "config.json");
const config = JSON.stringify({
  mcp: {
    servers: {
      broken: { type: "stdio", command: "/nonexistent/orvlet-row1677-server", args: ["--token", "sk-ant-row1677secretvalue000000"] },
    },
  },
});
await writeFile(configPath, config);
await writeFile(
  join(home, ".orvlet", "v2", "setting.json"),
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);

const report = { row: 1677, model: MODEL, endpoint: "Ollama OpenAI-compatible API on 127.0.0.1 (loopback recording proxy)", home, checks: [], approvals: [], errors: [], pageErrors: [], passed: false };
let desktop;
let page;
const check = (text, extra) => report.checks.push(extra ? { text, ...extra } : { text });
const shot = (name) => page.screenshot({ path: join(out, `${name}.png`) }).catch(() => {});
/** Commands that only look: allowed once so the agent can diagnose; everything else is denied. */
const READ_ONLY = /^(ls|cat|which|command -v|test|file|stat|head|tail|echo|type|whereis)\b/u;
const MUTATING = /(install|config\.json|\bWrite\b|\bEdit\b|npm |npx |brew |pip |uv |curl |wget |mkdir |chmod |ln |cp |mv )/u;

async function answerApproval() {
  const panel = page.getByTestId("permission-panel");
  if (!(await panel.count())) return false;
  const text = (await panel.first().innerText()).trim();
  const firstLine = text.split("\n").find((line) => line.trim()) ?? "";
  const commandMatch = /\n\s*\$?\s*([^\n]+)\n/u.exec(text);
  const command = commandMatch?.[1]?.trim() ?? "";
  const mutating = MUTATING.test(text) || !READ_ONLY.test(command);
  const kind = mutating ? "rejectOnce" : "allowOnce";
  report.approvals.push({ panel: text.slice(0, 1_200), title: firstLine, command, answered: kind });
  await shot(`approval-${report.approvals.length}`);
  const option = panel.first().locator(`[data-permission-option-kind="${kind}"]`);
  await option.first().focus();
  await option.first().press("Enter");
  await delay(500);
  return true;
}

try {
  console.log(`MCP Fix with agent real-model acceptance directory: ${home}`);
  desktop = await launchDesktop(fixture, "Orvlet MCP fix real model");
  page = desktop.page;
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId("settings-section-nav-mcp").click();
  const fix = page.getByTestId("mcp-fix-with-agent-broken");
  await fix.waitFor({ timeout: 90_000 });
  await shot("01-failed-row");
  await fix.click();
  const input = page.getByTestId("v4-composer-input").first();
  await input.waitFor({ timeout: 30_000 });
  const fixText = await input.innerText();
  assert.match(fixText, /The MCP server "broken" failed to start/u, fixText);
  assert.ok(!fixText.includes("sk-ant-row1677secretvalue000000"), "the token never reaches the task");
  check("Fix with agent opened a new task with the prefilled, redacted diagnosis, unsent", { composer: fixText });
  await shot("02-prefilled");
  const requestsBeforeSend = proxy.exchanges.length;
  assert.equal(requestsBeforeSend, 0, "nothing reached the model before Send");

  await page.getByTestId("v4-composer-send").first().click();
  check("The user pressed Send; the prefilled task went to the real local model");
  // Let the real agent work: answer approvals until it asks for a change (denied) and the turn ends.
  const started = Date.now();
  let idleSince = 0;
  while (Date.now() - started < 900_000) {
    const answered = await answerApproval().catch(() => false);
    if (answered) {
      idleSince = 0;
      continue;
    }
    const busy = await page.getByTestId("v4-stop").first().isVisible().catch(() => false);
    if (!busy && proxy.exchanges.length > 0) {
      idleSince ||= Date.now();
      if (Date.now() - idleSince > 8_000) break;
    } else {
      idleSince = 0;
    }
    await delay(1_000);
  }
  await shot("03-after-turn");
  const toolCalls = proxy.exchanges.flatMap((exchange) => exchange.toolCalls);
  report.toolCalls = toolCalls;
  report.finalAnswer = proxy.exchanges.filter((exchange) => exchange.offersTools).at(-1)?.answer ?? "";
  const denied = report.approvals.filter((approval) => approval.answered === "rejectOnce");
  assert.ok(denied.length >= 1, `the real agent's change stopped at a tool approval: ${JSON.stringify({ approvals: report.approvals, toolCalls })}`);
  check("The real agent's install or configuration change stopped at the normal tool approval and was denied", { denied: denied.map((approval) => approval.title + " " + approval.command) });
  assert.equal(await readFile(configPath, "utf8"), config, "the configuration file is unchanged");
  check("The MCP configuration file is byte-identical after the turn (nothing was written without approval)");
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error?.stack ?? String(error));
  if (page) {
    report.ui = (await page.locator("body").innerText().catch(() => "unavailable")).slice(0, 6_000);
    await shot("failure");
  }
  process.exitCode = 1;
} finally {
  if (desktop) await quitDesktop(desktop.app).catch(() => {});
  try {
    process.kill(-desktop?.app.process().pid, "SIGKILL");
  } catch {}
  report.modelExchanges = proxy.exchanges.map(summarize);
  await proxy.close();
  report.limitations = "Source Electron app on a disposable profile with a real local model (Ollama, loopback). The test denies every change request; it does not approve an install.";
  await writeFile(join(out, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ ...report, modelExchanges: report.modelExchanges.length }, null, 2));
}
