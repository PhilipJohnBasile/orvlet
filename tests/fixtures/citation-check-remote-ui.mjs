// Real Electron acceptance for specs/citation-check.md over a real SSH remote workspace (row 1201):
// the source desktop app connects through its SSH dialog to an unprivileged loopback sshd with its own
// HOME and keys, deploys the remote Host and agent, runs a task there, and the References card checks
// citations through Local Host -> remote Host -> remote agent runtime `session/checkCitations`.
// Run through scripts/verify-citation-check-remote.mjs.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { startScriptedModel, requestText } from "../../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";
import { connectRemoteWorkspace, startLanRelay, remoteProcessEvidence, startRemoteWorkspace, stopRemoteWorkspace } from "./remote-workspace-acceptance-helpers.mjs";

const ANSWER = [
  "The total is summed in src/cart.ts:2 and formatted at src/receipt.ts:4-5.",
  "",
  "src/receipt.ts:4",
  "```ts",
  "  const amount = total(items);",
  "```",
  "",
  "The logger lives in src/logger.ts:3 and the entry point ends at src/main.ts:40.",
].join("\n");
const receipt = "import { total } from './cart';\n\nexport function receipt(items) {\n  const amount = total(items);\n  return `Total: ${amount}`;\n}\n";
const model = await startScriptedModel(() => ({ text: ANSWER }));
const relay = await startLanRelay(model.port);
const fixture = await createAcpHome(relay.port, undefined, { modelHost: relay.host });
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const output = await mkdtemp(join(tmpdir(), "orvlet-citation-remote-"));
const local = join(fixture.home, "local project");
await (await import("node:fs/promises")).mkdir(local);
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    desktopChromiumHardwareAccelerationEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: local, workspacePurpose: "project" }],
    recentProjects: [local],
  }),
);
const report = { directory: fixture.home, output, checks: [], errors: [], passed: false };
let desktop;
let page;
let sshd;
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`ok - ${name}`);
};
async function badges() {
  const card = page.getByTestId("citation-check-card").last();
  if (!(await card.getByTestId("citation-check-item").count())) await card.locator("button[aria-expanded]").first().click();
  await card.getByTestId("citation-check-item").first().waitFor();
  return card.getByTestId("citation-check-item").evaluateAll((items) =>
    items.map((item) => ({
      status: item.querySelector("[data-status]")?.getAttribute("data-status"),
      location: item.querySelector("code")?.textContent?.trim(),
      detail: item.querySelector("p")?.textContent?.trim(),
    })),
  );
}

try {
  console.log(`Remote citation acceptance directory: ${fixture.home} (sshd output ${output})`);
  sshd = await startRemoteWorkspace({
    output,
    modelPort: model.port,
    files: {
      "src/cart.ts": "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price, 0);\n}\n",
      "src/receipt.ts": receipt,
      "src/main.ts": "import { receipt } from './receipt';\nconsole.log(receipt([]));\n",
    },
  });
  desktop = await launchDesktop(fixture, "Orvlet remote citation acceptance");
  page = desktop.page;
  page.on("pageerror", (error) => report.errors.push(error.message));
  report.remoteIdentity = await connectRemoteWorkspace(page, sshd, fixture.home, output);
  check("The real SSH dialog connects and persists the remote workspace identity", report.remoteIdentity);

  const composer = page.getByTestId("v4-composer-input").first();
  await composer.waitFor({ timeout: 60_000 });
  await waitFor(() => composer.isEditable(), "remote composer ready", 60_000);
  await composer.fill("Where is the receipt total computed?");
  await composer.press("Escape");
  // A remote workspace's model list comes from the remote Host; wait until it offers a model.
  await waitFor(() => page.getByTestId("v4-composer-send").first().isEnabled(), "send enabled (remote model available)", 90_000);
  await page.getByTestId("v4-composer-send").first().click();
  await waitFor(() => model.turnRequests.length > 0, "remote agent turn", 120_000);
  assert.ok(requestText(model.turnRequests[0]).includes(sshd.workspace) || JSON.stringify(model.turnRequests[0]).includes(sshd.workspace), "the turn runs in the remote workspace");
  report.remoteProcesses = await remoteProcessEvidence(sshd);
  assert.ok(report.remoteProcesses.remoteServer, "a remote Host runs under the sshd HOME");
  const summary = page.getByTestId("citation-check-summary").last();
  await waitFor(async () => /verified/u.test(await summary.innerText().catch(() => "")), "automatic reference check", 60_000);
  const first = await summary.innerText();
  assert.match(first, /3 verified/u);
  assert.match(first, /1 changed/u);
  assert.match(first, /1 not found/u);
  check("The References card checks the remote task's answer against the remote workspace's files", { summary: first, items: await badges(), remoteProcesses: report.remoteProcesses });

  await writeFile(join(sshd.workspace, "src/receipt.ts"), `${"// header\n".repeat(6)}${receipt}`);
  const card = page.getByTestId("citation-check-card").last();
  await card.getByTestId("citation-check-refresh").click();
  await waitFor(async () => !/3 verified/u.test(await summary.innerText()), "refreshed remote result", 60_000);
  const refreshed = await badges();
  assert.ok(refreshed.some((item) => item.detail?.includes("now at line 10")), JSON.stringify(refreshed));
  check("A change to the remote file is reported on Refresh (the remote runtime rereads it)", { summary: await summary.innerText() });

  const persisted = JSON.parse(await readFile(join(fixture.home, ".orvlet/v2/setting.json"), "utf8"));
  assert.ok(!persisted.recentProjects?.includes(sshd.workspace) || persisted.lastWorkspaceSession?.some((entry) => entry.kind === "remote"));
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
  report.limitations =
    "The SSH host is this Mac (unprivileged loopback sshd, separate HOME and keys); not a Linux host or a real network. Source Electron app, scripted loopback model.";
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
}
