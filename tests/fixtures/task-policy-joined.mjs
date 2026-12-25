// Source-build desktop acceptance: production UI → Local Host → stdio agent → scripted provider.
// All persistent data belongs to a disposable profile. No service/dispatcher/store is replaced.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { chromium } = require("playwright-core");
const model = await startFakeModel([]);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
const userData = join(directory, "electron-profile");
const report = {
  scope: "Actual source-built desktop, real Local Host and stdio agent; scripted local provider",
  directory,
  checks: [],
  failures: [],
};
const logs = [];
const requests = [];
let child;
let browser;
let page;
const killGroup = () => {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};
process.once("exit", killGroup);
const deadline = setTimeout(killGroup, 150_000);

async function waitFor(read, description, timeout = 30_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out: ${description}`);
}

await mkdir(userData, { recursive: true });
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({
    memoryEnabled: true,
    lastWorkspaceSession: [
      { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
    ],
    recentProjects: [fixture.workspace],
    chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
  }),
);
await writeFile(
  join(directory, ".orvlet/cli/command-sandbox.json"),
  JSON.stringify({
    version: 1,
    default: { mode: "read-only", network: "off", autoApprove: false },
    permissionProfiles: {
      "fixture-guardrails": {
        name: "Fixture guardrails",
        mode: "workspace-write",
        network: "off",
        autoApprove: false,
      },
    },
  }),
);
const memoryRoot = join(
  directory,
  ".orvlet/cli/memories/projects",
  `project-${createHash("sha256").update(fixture.workspace).digest("hex").slice(0, 16)}`,
  "memory",
);
await mkdir(memoryRoot, { recursive: true });
await writeFile(
  join(memoryRoot, "MEMORY.md"),
  "- JOINED-POLICY-MEMORY-7: disposable remembered fact.\n",
);
await writeFile(join(fixture.workspace, "README.md"), "# Joined policy fixture\n");

async function launch(label) {
  // The harness exports only its isolated paths plus PATH/TMPDIR: no inherited provider secrets.
  const env = {
    ...fixture.env,
    ORVLET_DESKTOP_HOME_DIR: directory,
    ORVLET_DESKTOP_USER_DATA_DIR: userData,
    ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
    ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet policy acceptance ${process.pid}`,
    ORVLET_HOME: join(directory, ".orvlet"),
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
  };
  child = spawn(
    require("electron"),
    [
      "--use-mock-keychain",
      "--disable-gpu",
      "--remote-debugging-port=0",
      join(root, "packages/desktop/out/main/index.js"),
    ],
    { cwd: root, env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let spawnError;
  child.once("error", (error) => {
    spawnError = error;
  });
  for (const stream of ["stdout", "stderr"])
    child[stream].on("data", (data) => logs.push({ label, stream, text: String(data) }));
  const endpoint = await waitFor(async () => {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null) throw new Error(`App exited ${child.exitCode}`);
    const match = logs
      .filter((log) => log.label === label)
      .map((log) => log.text)
      .join("")
      .match(/DevTools listening on (ws:\/\/[^\s]+)/);
    return match?.[1];
  }, "desktop debugging endpoint");
  browser = await chromium.connectOverCDP(endpoint);
  page = await waitFor(
    () =>
      browser
        .contexts()[0]
        ?.pages()
        .find((candidate) => !candidate.url().startsWith("devtools:")),
    "desktop window",
  );
  page.on("pageerror", (error) => logs.push({ label, stream: "pageerror", text: error.message }));
  page.on("request", (request) => requests.push(request.url()));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  await writeFile(join(directory, `${label}-body.txt`), await page.locator("body").innerText());
  await page.screenshot({ path: join(directory, `${label}.png`), fullPage: true });
}

async function stop() {
  await browser?.close().catch(() => {});
  browser = undefined;
  if (!child) return;
  const current = child;
  current.kill("SIGTERM");
  await Promise.race([new Promise((resolve) => current.once("exit", resolve)), delay(5_000)]);
  killGroup();
  child = undefined;
}

async function send(marker, expectedMemory) {
  const previous = model.turnRequests.length;
  await page.getByTestId("v4-composer-input").fill(`${marker}: Reply with the fixture response.`);
  await page.getByTestId("v4-composer-send").click();
  // The real memory extraction subagent also offers tools. Select the actual user turn rather
  // than confusing an extraction request with the next composer submission.
  const request = await waitFor(
    () =>
      model.turnRequests.slice(previous).find((body) => {
        const lastUser = body.messages.filter((message) => message.role === "user").at(-1);
        return lastUser?.content === `${marker}: Reply with the fixture response.`;
      }),
    `${marker} provider request`,
  );
  const body = JSON.stringify(request);
  assert.match(body, new RegExp(marker));
  assert.equal(
    body.includes("JOINED-POLICY-MEMORY-7"),
    expectedMemory,
    `${marker} effective memory`,
  );
}

async function memoryMenu(expected) {
  // Checkbox selection and the header's controlled menu can settle on separate React commits.
  // Start each observation from the same closed state, using real keyboard and pointer input.
  await page.keyboard.press("Escape");
  const trigger = page.getByTestId("workspace-more-button");
  await waitFor(
    async () => (await trigger.getAttribute("aria-expanded")) === "false",
    "closed task menu",
  );
  await page.locator('[data-slot="dropdown-menu-content"]').waitFor({ state: "detached" });
  await trigger.click();
  await waitFor(
    async () => (await trigger.getAttribute("aria-expanded")) === "true",
    "opened task menu",
  );
  await writeFile(
    join(directory, `menu-${model.turnRequests.length}-${expected}.txt`),
    await page.locator("body").innerText(),
  );
  const item = page.getByTestId("task-menu-task-memory");
  await item.waitFor();
  await waitFor(
    async () => (await item.getAttribute("aria-checked")) === String(expected),
    "runtime memory checkbox",
  );
  return item;
}

try {
  console.log(`Joined task policy acceptance directory: ${directory}`);
  await launch("initial");
  report.checks.push("Actual desktop, Local Host, workspace and production composer opened");
  const picker = page.getByTestId("v4-composer-permission-profile-trigger");
  // Control grouping: the picker now lives in the composer's Options popover.
  await page.getByTestId("v4-composer-options").click();
  await picker.click();
  await page.getByTestId("v4-composer-permission-profile-item-fixture-guardrails").click();
  await page.getByRole("button", { name: "Keep current permissions", exact: true }).click();
  assert.equal(await picker.getAttribute("aria-label"), "Permission profile: Project settings");
  await page.getByTestId("v4-composer-options").click();
  await picker.click();
  await page.getByTestId("v4-composer-permission-profile-item-fixture-guardrails").click();
  await page.getByRole("button", { name: "Use Fixture guardrails", exact: true }).click();
  assert.equal(await picker.getAttribute("aria-label"), "Permission profile: Fixture guardrails");
  report.checks.push(
    "Actual draft picker cancelled then explicitly confirmed a named widening profile",
  );
  await send("JOINED-POLICY-FIRST", true);
  await page.getByTestId("v4-composer-options").click();
  await page.getByTestId("v4-composer-permission-profile-chip").waitFor({ timeout: 30_000 });
  await waitFor(() => model.turnRequests.length > 0, "real agent provider request");
  assert.equal(
    await page.getByTestId("v4-composer-permission-profile-chip").getAttribute("aria-label"),
    "Permission profile: Fixture guardrails",
  );
  assert.match(JSON.stringify(model.turnRequests[0]), /JOINED-POLICY-MEMORY-7/);
  report.checks.push(
    "Production SessionPane/Host/agent created the named profile task and its first request contains memory",
  );
  const profileDirectory = join(directory, ".orvlet/cli/session-permission-profiles");
  const profileFiles = await readdir(profileDirectory);
  const snapshots = await Promise.all(
    profileFiles.map(async (file) =>
      JSON.parse(await readFile(join(profileDirectory, file), "utf8")),
    ),
  );
  const selectedSnapshot = snapshots.find((snapshot) => snapshot.id === "fixture-guardrails");
  assert.equal(selectedSnapshot?.policy.mode, "workspace-write");
  assert.equal(selectedSnapshot?.policy.network, "off");
  report.profileSnapshot = selectedSnapshot;
  report.profileSessionId = profileFiles[snapshots.indexOf(selectedSnapshot)].replace(
    /\.json$/,
    "",
  );
  await page.screenshot({ path: join(directory, "created.png"), fullPage: true });
  await (await memoryMenu(true)).click();
  await page
    .getByText("Memory is off for this task from its next message.", { exact: true })
    .waitFor();
  await memoryMenu(false);
  await page.keyboard.press("Escape");
  await send("JOINED-POLICY-MEMORY-OFF", false);
  report.checks.push(
    "Actual task menu → SessionPane → workspace lease → Host → real agent changed the snapshot and removed memory from the next provider request",
  );
  await page.getByTestId("task-new-button").click();
  const nextPicker = page.getByTestId("v4-composer-permission-profile-trigger");
  await page.getByTestId("v4-composer-options").click();
  await nextPicker.waitFor();
  assert.equal(await nextPicker.getAttribute("aria-label"), "Permission profile: Project settings");
  await writeFile(join(directory, "new-draft-body.txt"), await page.locator("body").innerText());
  await page.screenshot({ path: join(directory, "new-draft.png"), fullPage: true });
  await send("JOINED-POLICY-NEW-TASK", true);
  await waitFor(
    async () => (await page.getByTestId("v4-composer-permission-profile-trigger").count()) === 0,
    "second task promotion",
  );
  assert.equal(await page.getByTestId("v4-composer-permission-profile-chip").count(), 0);
  report.checks.push(
    "Before any app restart, New task resets the profile to Project settings; a second real task has no inherited profile and retains its own enabled project memory",
  );
  await page.getByTestId(`task-item-${report.profileSessionId}`).click();
  await page.getByTestId("v4-composer-options").click();
  await page.getByTestId("v4-composer-permission-profile-chip").waitFor();
  await stop();
  const sandboxPath = join(directory, ".orvlet/cli/command-sandbox.json");
  const changedSettings = JSON.parse(await readFile(sandboxPath, "utf8"));
  changedSettings.permissionProfiles["fixture-guardrails"] = {
    name: "Changed profile",
    mode: "read-only",
    network: "off",
    autoApprove: false,
  };
  await writeFile(sandboxPath, JSON.stringify(changedSettings));
  await launch("reopened");
  await page.getByTestId(`task-item-${report.profileSessionId}`).click();
  await page.getByTestId("v4-composer-options").click();
  await page.getByTestId("v4-composer-permission-profile-chip").waitFor({ timeout: 30_000 });
  assert.equal(
    await page.getByTestId("v4-composer-permission-profile-chip").getAttribute("aria-label"),
    "Permission profile: Fixture guardrails",
  );
  await memoryMenu(false);
  await page.keyboard.press("Escape");
  await send("JOINED-POLICY-RESTART-OFF", false);
  report.checks.push(
    "Full app/Host/agent restart restored the original named profile despite an edited profile definition and the memory-off snapshot; resumed request still excludes memory",
  );
  await (await memoryMenu(false)).click();
  await page
    .getByText("Memory is on for this task from its next message.", { exact: true })
    .waitFor();
  await memoryMenu(true);
  await page.keyboard.press("Escape");
  await send("JOINED-POLICY-MEMORY-ON", true);
  report.checks.push(
    "Actual task menu re-enabled memory and the next real provider request includes the original retained memory index",
  );
  await page.screenshot({ path: join(directory, "restored-memory.png"), fullPage: true });
  assert.match(await readFile(join(memoryRoot, "MEMORY.md"), "utf8"), /JOINED-POLICY-MEMORY-7/);
  const logDirectory = join(directory, ".orvlet/cli/log");
  const logFiles = (await readdir(logDirectory)).filter((file) => file.endsWith(".jsonl"));
  const events = (
    await Promise.all(logFiles.map((file) => readFile(join(logDirectory, file), "utf8")))
  ).flatMap((content) =>
    content
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  );
  report.memoryEvents = events
    .filter(
      (event) =>
        event.message === "v4 task memory set" && event.sessionId === report.profileSessionId,
    )
    .map((event) => ({ sessionId: event.sessionId, enabled: event.context.enabled }));
  assert.deepEqual(
    report.memoryEvents.map((event) => event.enabled),
    [false, true],
  );
  report.checks.push(
    "Agent logs independently identify exactly one off and one on command for the same persisted task; the memory file remains intact",
  );
} catch (error) {
  report.failures.push(error.stack ?? String(error));
  process.exitCode = 1;
  if (page && !page.isClosed()) {
    await writeFile(
      join(directory, "failure-body.txt"),
      await page
        .locator("body")
        .innerText()
        .catch(() => "unavailable"),
    );
    await page.screenshot({ path: join(directory, "failure.png"), fullPage: true }).catch(() => {});
  }
} finally {
  await stop();
  clearTimeout(deadline);
  process.off("exit", killGroup);
  await model.close();
  await writeFile(join(directory, "requests.json"), JSON.stringify(model.turnRequests, null, 2));
  await writeFile(join(directory, "events.json"), JSON.stringify({ logs, requests }, null, 2));
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
