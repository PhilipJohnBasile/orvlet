// Source-built Electron acceptance for specs/agent-profiles.md, "Agent provisioning manifest"
// (row 1377). Disposable home, mock keychain, no model, no network. Run (single Electron lock):
//   node --import tsx tests/fixtures/agent-provisioning-ui.mjs
// Needs the CLI build, `node scripts/build-desktop-agent-cli.mjs` and
// `pnpm --dir packages/desktop run build:no-runtime-assets` first.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const fixture = await createAcpHome(1);
const directory = fixture.home;
const agentsDir = join(directory, ".orvlet", "agents");
const credentialDir = join(directory, ".orvlet", "provider-credentials");
const report = { directory, checks: [], errors: [], passed: false };
let app;
let page;
let pid;
const logs = [];

const kill = () => {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};
const watchdog = setTimeout(kill, 900_000);
process.once("exit", kill);

const entry = (name, extra = {}) => ({ name, description: `${name} agent`, systemPrompt: `You are ${name}.`, tools: ["Read", "Grep"], ...extra });
const manifest = (agents) => JSON.stringify({ format: "orvlet.agent-provisioning", version: 1, organization: { name: "Acme IT" }, agents });
const original = manifest([entry("finance-analyst", { credentialReferences: [{ provider: "acme-gateway" }] }), entry("support-triage", { permissionMode: "plan" })]);

async function launch() {
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet provisioning ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 180_000,
  });
  pid = app.process().pid;
  app.process().stdout.on("data", (data) => logs.push(String(data)));
  app.process().stderr.on("data", (data) => logs.push(String(data)));
  page = await app.firstWindow();
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("task-settings-button").waitFor({ timeout: 180_000 });
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Subagents", exact: true }).click();
  await page.getByTestId("agent-provisioning-panel").waitFor({ timeout: 60_000 });
}
async function close() {
  const child = app.process();
  await app.close().catch(() => {});
  kill();
  pid = undefined;
  assert.ok(child.exitCode === 0 || child.exitCode === null || child.signalCode !== null, "Electron closed");
  app = undefined;
}
const importBox = () => page.getByLabel("Provisioning manifest to import");
const planText = async () => (await page.getByTestId("agent-provisioning-plan").innerText()).replace(/\s+/gu, " ");
async function review(text) {
  await importBox().fill(text);
  await page.getByRole("button", { name: "Review import", exact: true }).click();
  await page.getByTestId("agent-provisioning-plan").waitFor({ timeout: 20_000 });
}
const snapshot = async (dir) => Object.fromEntries(await Promise.all((await readdir(dir)).map(async (name) => [name, (await readFile(join(dir, name))).toString("base64")])));

try {
  await mkdir(credentialDir, { recursive: true });
  await writeFile(join(credentialDir, "provider-a.bin"), "opaque-credential-bytes");
  await mkdir(agentsDir, { recursive: true });
  await writeFile(join(agentsDir, "personal-notes.md"), "---\nname: personal-notes\ndescription: mine\n---\nMine.\n");
  await writeFile(join(directory, ".orvlet/v2/setting.json"), JSON.stringify({
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }));
  const credentialsBefore = await snapshot(credentialDir);
  console.log("Agent provisioning acceptance directory:", directory);

  // 1. Review shows every entry's details and writes nothing; widening and secrets are refused.
  await launch();
  const withRefusals = JSON.stringify({
    ...JSON.parse(original),
    agents: [
      ...JSON.parse(original).agents,
      entry("wide-open", { defaultPermissionMode: "full" }),
      entry("leaky-agent", { description: "token sk-abcdefghijklmnopqrstuvwxyz0123456789" }),
    ],
  });
  await review(withRefusals);
  let text = await planText();
  assert.match(text, /Manifest labeled "Acme IT" \(not verified\)/u);
  assert.match(text, /finance-analyst · New/u);
  assert.match(text, /support-triage · New/u);
  assert.match(text, /wide-open · Cannot be imported/u);
  assert.match(text, /leaky-agent · Cannot be imported .*must not contain a secret/u);
  assert.doesNotMatch(text, /sk-abcdefghijklmnopqrstuvwxyz/u, "the refused secret is not echoed");
  assert.match(text, /Needs provider setup: acme-gateway\. Credentials are not imported\./u);
  assert.match(text, /needs acme-gateway \(not set up\); credentials are never imported/u);
  assert.match(text, /Instructions You are finance-analyst\./u);
  assert.match(text, /Tools Read, Grep/u);
  assert.match(text, /plans before acting; cannot raise permissions or approve tools/u);
  assert.match(text, /Identity Local profile \(an identity is assigned on import\) · organization label "Acme IT" from the manifest, not verified/u);
  assert.deepEqual((await readdir(agentsDir)).sort(), ["personal-notes.md"], "review wrote nothing");
  report.checks.push("Review shows instructions, identity, provider reference status, tools and permissions per entry, refuses Full access and a secret-bearing entry without echoing it, and writes nothing");

  // 2. Import writes the profiles inactive; one is activated explicitly.
  await page.getByRole("button", { name: "Import as inactive", exact: true }).click();
  await page.getByTestId("agent-provisioning-imported").waitFor({ timeout: 20_000 });
  assert.deepEqual((await readdir(agentsDir)).sort(), ["finance-analyst.md", "personal-notes.md", "support-triage.md"]);
  const imported = async () => (await page.getByTestId("agent-provisioning-imported").innerText()).replace(/\s+/gu, " ");
  text = await imported();
  assert.match(text, /finance-analyst · Inactive: check it, then activate/u);
  assert.match(text, /support-triage · Inactive: check it, then activate/u);
  const identityOf = (value, name) => value.match(new RegExp(`${name} · [^]*?Local profile ([0-9a-f-]{36})`, "u"))?.[1];
  const financeId = identityOf(text, "finance-analyst");
  assert.ok(financeId, text);
  await page.getByRole("button", { name: "Activate finance-analyst", exact: true }).click();
  await page.waitForFunction(() => /finance-analyst · Active/u.test(document.querySelector('[data-testid="agent-provisioning-imported"]')?.innerText.replace(/\s+/gu, " ") ?? ""), null, { timeout: 20_000 });
  assert.match(await imported(), /support-triage · Inactive/u);
  report.checks.push(`Import as inactive writes both profiles disabled with a local identity (finance-analyst ${financeId}); only finance-analyst became active, by its Activate button`);

  // 3. Export through the real Host service.
  await page.getByRole("button", { name: "Export agents", exact: true }).click();
  const exportedBox = page.getByLabel("Exported provisioning manifest");
  await exportedBox.waitFor({ timeout: 20_000 });
  const exported = await exportedBox.inputValue();
  const parsed = JSON.parse(exported);
  assert.deepEqual(parsed.agents.map((agent) => agent.name).sort(), ["finance-analyst", "personal-notes", "support-triage"]);
  assert.deepEqual(parsed.agents.find((agent) => agent.name === "finance-analyst").credentialReferences, [{ provider: "acme-gateway" }]);
  assert.equal(parsed.agents.find((agent) => agent.name === "finance-analyst").id, financeId);
  assert.ok(parsed.agents.every((agent) => /^[0-9a-f-]{36}$/u.test(agent.id)), "every exported profile has a local identity");
  assert.doesNotMatch(exported, /opaque-credential-bytes/u);
  report.checks.push("Export lists the user's profiles with their local identities and credential references and no credential bytes");
  await close();

  // 4. Restart: the same manifest is already present, identities and activation state are kept.
  await launch();
  await page.getByTestId("agent-provisioning-imported").waitFor({ timeout: 20_000 });
  text = await imported();
  assert.match(text, /finance-analyst · Active/u);
  assert.match(text, /support-triage · Inactive: check it, then activate/u);
  await review(exported);
  text = await planText();
  assert.equal((text.match(/Already present/gu) ?? []).length, 3, text);
  await page.getByRole("button", { name: "Export agents", exact: true }).click();
  await page.getByLabel("Exported provisioning manifest").waitFor({ timeout: 20_000 });
  const reexported = JSON.parse(await page.getByLabel("Exported provisioning manifest").inputValue());
  assert.deepEqual(
    reexported.agents.map((agent) => [agent.name, agent.id]).sort(),
    parsed.agents.map((agent) => [agent.name, agent.id]).sort(),
    "identities are stable across a restart",
  );
  report.checks.push("After an app restart: finance-analyst is still active and support-triage still inactive, the exported manifest plans every entry as already present, and a new export has the same identities");

  // 5. A conflicting entry never overwrites; Keep both adds an inactive copy.
  const changed = manifest([entry("finance-analyst", { systemPrompt: "Changed by IT." })]);
  await review(changed);
  assert.match(await planText(), /finance-analyst · Conflicts with an existing profile/u);
  await page.getByLabel("How to import finance-analyst").selectOption("keep-both");
  await page.getByRole("button", { name: "Import as inactive", exact: true }).click();
  await page.waitForFunction(() => /finance-analyst-imported · Inactive/u.test(document.querySelector('[data-testid="agent-provisioning-imported"]')?.innerText.replace(/\s+/gu, " ") ?? ""), null, { timeout: 20_000 });
  assert.match(await readFile(join(agentsDir, "finance-analyst.md"), "utf8"), /You are finance-analyst\./u);
  assert.match(await readFile(join(agentsDir, "finance-analyst-imported.md"), "utf8"), /Changed by IT\./u);
  report.checks.push("A conflicting entry keeps the existing profile and the copy lands inactive as finance-analyst-imported");

  // 6. Revoke removes only identical profiles and never touches credentials or other profiles.
  await importBox().fill(original);
  await page.getByRole("button", { name: "Revoke imported agents", exact: true }).click();
  await page.waitForFunction(() => document.body.innerText.includes("Recently deleted"), null, { timeout: 20_000 });
  const left = (await readdir(agentsDir)).sort();
  assert.deepEqual(left, ["finance-analyst-imported.md", "personal-notes.md"], `revoked the identical profiles only: ${left}`);
  assert.deepEqual(await snapshot(credentialDir), credentialsBefore, "credential store untouched");
  await access(join(agentsDir, "personal-notes.md"));
  report.checks.push("Revoke removed the two identical profiles (restorable under Recently deleted), kept the personal and the imported copy, and left the credential store byte-identical");

  assert.deepEqual(report.errors, []);
  report.passed = true;
  await page.screenshot({ path: join(directory, "agent-provisioning.png") });
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  if (page) report.ui = await page.locator("body").innerText().catch(() => "unavailable");
} finally {
  clearTimeout(watchdog);
  if (app) await app.close().catch(() => {});
  kill();
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  await writeFile(join(directory, "app.log"), logs.join(""));
  console.log("Agent provisioning receipt:", join(directory, "receipt.json"), "passed:", report.passed);
}
if (!report.passed) process.exitCode = 1;
