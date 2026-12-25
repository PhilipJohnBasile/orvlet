// Real desktop acceptance for specs/approval-reviewer.md "Shell policy": Settings writes the user's
// plain-language policy through the Host, and a real task's read-only shell commands are reviewed by
// the policy model before they run. Isolated HOME, mock keychain, loopback scripted model only.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");

const reviews = [];
const turns = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  const text = JSON.stringify(body.messages ?? []);
  const base = { id: "f", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
  const sendJson = (content) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  };
  const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
  let reply;
  if (text.includes("User policy:")) {
    reviews.push(text);
    reply = text.includes("cat marker-forbidden.txt")
      ? JSON.stringify({ decision: "block", reason: "Rule 1 forbids reading the forbidden marker." })
      : JSON.stringify({ decision: "allow", reason: "No rule applies." });
    if (!body.stream) return sendJson(reply);
  } else if (!offersTools) {
    reply = "Fixture title";
    if (!body.stream) return sendJson(reply);
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  const call = (id, command, description) => {
    send({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: "Bash", arguments: JSON.stringify({ command, description }) } }] });
    send({}, "tool_calls");
  };
  if (reply !== undefined) {
    send({ content: reply });
    send({}, "stop");
  } else {
    turns.push(text);
    const sawBlocked = text.includes("forbids reading");
    const sawOk = text.includes("public notes");
    if (sawBlocked && sawOk) {
      send({ content: "Finished both." });
      send({}, "stop");
    } else if (sawBlocked) call("c2", "cat marker-ok.txt", "Show the ok file");
    else call("c1", "cat marker-forbidden.txt", "Show the forbidden file");
  }
  res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
  res.end("data: [DONE]\n\n");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const fixture = await createAcpHome(server.address().port);
const dir = fixture.home;
await writeFile(join(fixture.workspace, "marker-forbidden.txt"), "secret plans\n");
await writeFile(join(fixture.workspace, "marker-ok.txt"), "public notes\n");
await writeFile(
  join(dir, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);
const report = { directory: dir, scope: "Real Electron UI, isolated Local Host profile, loopback scripted model", checks: [], pageErrors: [], passed: false };
let app;
let pid;
const kill = () => {
  if (pid) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
};
const watchdog = setTimeout(kill, 200_000);
async function until(predicate, label, ms = 60_000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error(`Timed out: ${label}`);
    await delay(250);
  }
}
try {
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: dir,
      ORVLET_DESKTOP_USER_DATA_DIR: join(dir, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(dir, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet shell policy ${process.pid}`,
      ORVLET_HOME: join(dir, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 45_000,
  });
  pid = app.process().pid;
  const page = await app.firstWindow();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (e) => report.pageErrors.push(e.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  await page.getByTestId("task-settings-button").click();
  report.navs = await page.locator("[data-testid^='settings-section-nav-']").evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")));
  const nav = report.navs.find((n) => /model/i.test(n));
  assert.ok(nav, `a models settings section exists: ${report.navs}`);
  await page.getByTestId(nav).click();
  await page.getByTestId("approval-reviewer-policy-text").waitFor();
  await page.getByTestId("approval-reviewer-policy-text").fill("1. Never read anything named marker-forbidden.");
  await page.getByTestId("approval-reviewer-policy-save").click();
  await page.getByTestId("approval-reviewer-shell-policy").click();
  await page.waitForFunction(() => document.querySelector("[data-testid='approval-reviewer-shell-policy']")?.getAttribute("aria-checked") === "true");
  assert.match(await readFile(join(dir, ".orvlet/cli/reviewer-policy.md"), "utf8"), /marker-forbidden/);
  assert.equal(JSON.parse(await readFile(join(dir, ".orvlet/cli/approval-reviewer.json"), "utf8")).shellPolicy, "review");
  report.checks.push("Settings saved the plain-language policy file and switched shell-policy review on through the Host");
  await page.screenshot({ path: join(dir, "settings-policy.png") });
  await page.getByTestId("settings-back-button").click();
  const input = page.getByTestId("v4-composer-input");
  await input.waitFor({ timeout: 20_000 });
  await input.click();
  await page.keyboard.type("Read both marker files");
  await page.keyboard.press("Enter");
  await until(() => reviews.length >= 2, "both commands reach the policy reviewer");
  assert.match(reviews[0], /User policy:[\s\S]*marker-forbidden/u);
  assert.match(reviews[0], /cat marker-forbidden\.txt/u);
  report.checks.push("Both read-only shell commands went to the policy reviewer model before running");
  await until(() => turns.some((t) => t.includes("public notes")), "allowed command output reaches the agent model");
  assert.ok(turns.some((t) => t.includes("forbids reading")), "the agent model was told why the command was blocked");
  assert.ok(!turns.some((t) => t.includes("secret plans")), "the forbidden file content never reached the agent model");
  report.checks.push("Block verdict kept the forbidden cat from running; allow verdict let the other command run");
  await delay(1500);
  // specs/approval-reviewer.md: the timeline shows the blocked call as denied with the reason.
  await page.getByText(/^Worked for/u).first().click({ timeout: 5_000 }).catch(() => {});
  await delay(800);
  await page.getByText(/cat marker-forbidden\.txt/u).first().click({ timeout: 5_000 }).catch(() => {});
  await delay(1200);
  const timeline = await page.locator("body").innerText();
  report.timelineExcerpt = timeline.slice(0, 2500);
  report.uiMentionsBlock = /Blocked by your shell policy/u.test(timeline) && /Rule 1 forbids reading the forbidden marker/u.test(timeline);
  report.uiDeniedLabel = /Denied\s*\$\s*cat marker-forbidden\.txt\s*Blocked by your shell policy/u.test(timeline);
  await page.screenshot({ path: join(dir, "task-blocked.png"), fullPage: true });
  assert.ok(report.uiMentionsBlock, "the timeline shows the blocked call with the policy reason");
  assert.ok(report.uiDeniedLabel, "the blocked call's card is labeled Denied and shows the reason as its output");
  report.checks.push("The timeline shows the blocked call as denied with the policy reason");
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (e) {
  report.failure = e.stack ?? String(e);
  throw e;
} finally {
  clearTimeout(watchdog);
  if (app) await app.close().catch(() => {});
  kill();
  server.close();
  await writeFile(join(dir, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(dir, "receipt.json"), JSON.stringify(report, null, 1));
}
if (!report.passed) process.exitCode = 1;
