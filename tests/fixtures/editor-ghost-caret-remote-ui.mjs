// Real Electron acceptance for specs/ghost-caret-indicators.md over a real SSH remote workspace
// (row 1170): a remote task's Read of a file open in the remote file editor draws a ghost caret.
// Run through scripts/verify-editor-ghost-caret-remote.mjs.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { startScriptedModel } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, textOf, waitFor } from "./desktop-acceptance-helpers.mjs";
import { connectRemoteWorkspace, startLanRelay, remoteProcessEvidence, startRemoteWorkspace, stopRemoteWorkspace } from "./remote-workspace-acceptance-helpers.mjs";

const B = "import { total } from './cart';\n\nexport function receipt(items) {\n  const amount = total(items);\n  return `Total: ${amount}`;\n}\n";
const SLOW = "I looked at the remote receipt formatting for a while.";
let remoteWorkspace = "";
const lastUserText = (body) => textOf([...(body.messages ?? [])].reverse().find((m) => m.role === "user" && !textOf(m.content).trimStart().startsWith("<system-reminder>"))?.content);
const model = await startScriptedModel((body) => {
  const last = (body.messages ?? []).at(-1) ?? {};
  const user = lastUserText(body);
  if (last.role === "tool" || (last.role === "user" && textOf(last.content).trimStart().startsWith("<system-reminder>") && (body.messages ?? []).some((m) => m.role === "tool"))) {
    return /CMD read/u.test(user) ? { text: SLOW, streamDelaysMs: Array.from(SLOW, () => 180) } : { text: "Agent step finished." };
  }
  if (/CMD read/u.test(user)) {
    return { toolCall: { name: "Read", arguments: { file_path: join(remoteWorkspace, "src/receipt.ts"), offset: 3, limit: 3 } } };
  }
  if (/CMD write/u.test(user)) {
    return { toolCall: { name: "Write", arguments: { file_path: join(remoteWorkspace, "NOTES.md"), content: "Remote walkthrough evidence\n" } } };
  }
  return { text: "Ready." };
});
const relay = await startLanRelay(model.port);
const fixture = await createAcpHome(relay.port, undefined, { modelHost: relay.host });
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const output = await mkdtemp(join(tmpdir(), "orvlet-caret-remote-"));
const local = join(fixture.home, "local project");
await mkdir(local);
await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({
  desktopChromiumHardwareAccelerationEnabled: false, settingsSyncFirstRunPromptHandled: true,
  lastWorkspaceSession: [{ kind: "local", workspacePath: local, workspacePurpose: "project" }], recentProjects: [local],
}));
const report = { directory: fixture.home, output, checks: [], errors: [], passed: false };
let desktop;
let page;
let sshd;
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`ok - ${name}`);
};
async function submit(text) {
  const composer = page.getByTestId("v4-composer-input").first();
  await waitFor(() => composer.isEditable(), "composer ready", 60_000);
  await composer.fill(text);
  await composer.press("Escape");
  // A remote workspace's model list comes from the remote Host; wait until it offers a model.
  await waitFor(() => page.getByTestId("v4-composer-send").first().isEnabled(), "send enabled (remote model available)", 90_000);
  await page.getByTestId("v4-composer-send").first().click();
}

try {
  console.log(`Remote ghost-caret acceptance directory: ${fixture.home} (sshd output ${output})`);
  sshd = await startRemoteWorkspace({ output, files: { "src/cart.ts": "export const total = () => 0;\n", "src/receipt.ts": B } });
  remoteWorkspace = sshd.workspace;
  desktop = await launchDesktop(fixture, "Orvlet remote caret acceptance");
  // Keep the app's own log lines about the sessions index and conversations for diagnosis.
  report.appLog = [];
  let pendingLog = "";
  for (const stream of [desktop.app.process().stdout, desktop.app.process().stderr]) {
    stream?.on("data", (chunk) => {
      pendingLog += String(chunk);
      const lines = pendingLog.split("\n");
      pendingLog = lines.pop() ?? "";
      for (const line of lines) {
        if (/agent-presence-diag|sessions[_-]index|subscribeSessionsIndex|lifecycle|not running/iu.test(line) && report.appLog.length < 3000) {
          report.appLog.push(line.slice(0, 400));
        }
      }
    });
  }
  page = desktop.page;
  page.on("pageerror", (error) => report.errors.push(error.message));
  report.console = [];
  page.on("console", (message) => {
    if (["error", "warning"].includes(message.type()) || /sessions.?index|presence|conversation/iu.test(message.text())) {
      if (report.console.length < 200) report.console.push(`${message.type()}: ${message.text().slice(0, 300)}`);
    }
  });
  report.remoteIdentity = await connectRemoteWorkspace(page, sshd, fixture.home, output);
  await submit("Start a remote task.");
  await page.getByText("Ready.", { exact: true }).first().waitFor({ timeout: 120_000 });
  report.remoteProcesses = await remoteProcessEvidence(sshd);
  assert.ok(report.remoteProcesses.remoteServer);
  check("A task runs in the real SSH remote workspace", { identity: report.remoteIdentity, remoteProcesses: report.remoteProcesses });

  // Open the remote file in the file editor.
  const items = page.locator('[data-testid^="workspace-item-"]').filter({ hasText: "remote-clip-project" });
  const item = (await items.count()) ? items.first() : page.getByTestId(`workspace-item-${sshd.workspace}`);
  await item.hover();
  await item.getByRole("button", { name: "Show files", exact: true }).click();
  await page.getByRole("treeitem").filter({ hasText: "src" }).first().click();
  await page.getByRole("treeitem").filter({ hasText: "receipt.ts" }).first().click();
  await page.getByTestId("file-editor-content").waitFor({ timeout: 60_000 });
  await waitFor(async () => (await page.getByTestId("file-editor-content").innerText()).includes("receipt"), "remote file in the editor");
  check("The remote file opens in the file editor");

  await submit("CMD read the remote receipt");
  const caret = page.locator(".cm-agent-caret");
  try {
    await waitFor(async () => (await caret.count()) > 0, "ghost caret for the remote task's Read", 45_000);
  } catch (error) {
    // Diagnostics: the mounted editor's routing props (read-only observation).
    report.editorRoute = await page.evaluate(() => {
      const element = document.querySelector('[data-testid="file-editor"]');
      const key = element && Object.keys(element).find((name) => name.startsWith("__reactFiber$"));
      for (let fiber = key && element[key]; fiber; fiber = fiber.return) {
        const props = fiber.memoizedProps;
        if (props?.workspaceRoot && props?.path) return { workspaceRoot: props.workspaceRoot, workspaceIdentity: props.workspaceIdentity ?? null, remoteSessionId: props.remoteSessionId ?? null, path: props.path };
      }
      return null;
    }).catch(() => null);
    report.readCalls = model.turnRequests.flatMap((body) => (body.messages ?? []).flatMap((m) => (m.tool_calls ?? []).map((call) => call.function?.arguments)));
    throw error;
  }
  const labelText = (await page.locator(".cm-agent-label").count()) ? await page.locator(".cm-agent-label").first().innerText() : "";
  const rangeLines = await page.locator(".cm-agent-range").count();
  await page.screenshot({ path: join(output, "remote-ghost-caret.png"), fullPage: true });
  assert.match(labelText, /reading/u);
  assert.equal(rangeLines, 3);
  check("The remote task's Read of the open remote file draws a ghost caret with label and range", { labelText, rangeLines });
  await page.getByText(SLOW, { exact: true }).first().waitFor({ timeout: 45_000 });
  await waitFor(async () => (await page.locator(".cm-agent-caret:not(.cm-agent-recent)").count()) === 0, "active caret ends", 30_000);
  check("The active caret ends when the remote task stops running");

  // The walkthrough of the remote task is built by the remote Host that owns it: a turn that
  // changes a remote file gets a walkthrough card (empty turns hide it).
  await submit("CMD write the remote notes");
  await waitFor(async () => {
    await approveOnceIfAsked(page);
    return (await readFile(join(remoteWorkspace, "NOTES.md"), "utf8").catch(() => "")).includes("Remote walkthrough evidence");
  }, "remote write on the remote workspace", 60_000);
  const walkthrough = page.getByTestId("task-walkthrough-summary").last();
  await waitFor(async () => {
    const text = await walkthrough.innerText().catch(() => "");
    return text && !/Reading recorded events/u.test(text) ? text : false;
  }, "remote walkthrough summary", 30_000);
  const walkthroughText = await walkthrough.innerText();
  assert.doesNotMatch(walkthroughText, /unavailable|Session not found/u, walkthroughText);
  assert.match(walkthroughText, /1 file changed/u, walkthroughText);
  check("The remote task's walkthrough is built by the remote Host", { walkthroughText });
  assert.deepEqual(report.errors, [], "no renderer page errors");
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (desktop) await quitDesktop(desktop.app).catch(() => {});
  try {
    process.kill(-desktop?.app.process().pid, "SIGKILL");
  } catch {}
  await stopRemoteWorkspace(sshd, output);
  await relay.close();
  report.relayRefusedForeignConnections = relay.refused();
  await model.close();
  report.limitations = "The SSH host is this Mac (unprivileged loopback sshd, separate HOME and keys); not a Linux host or a real network. Source Electron app, scripted loopback model.";
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}
