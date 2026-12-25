import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, BrowserWindow, ipcMain, Menu, session } from "electron";
import { createCommandSandboxSettingsAccess } from "../../packages/services/src/system/commandSandboxSettings.js";

const directory = process.env.ORVLET_POLICY_FIXTURE_DIR!;
const workspace = join(directory, "workspace");
const filePath = join(process.env.HOME!, ".orvlet/cli/command-sandbox.json");
const memoryPath = join(directory, "fixture-session-memory.json");
const sandbox = createCommandSandboxSettingsAccess({ settingsPath: filePath });
app.setPath("userData", join(directory, "userData"));
app.disableHardwareAcceleration();
let window: BrowserWindow;
let writes = 0;
let externalRequests = 0;
const memoryCommands: unknown[] = [];
const errors: string[] = [];
const timer = setTimeout(() => {
  console.error("Policy controls fixture timed out");
  app.exit(1);
}, 60_000);
const evaluate = (code: string) => window.webContents.executeJavaScript(code);
async function poll(code: string) {
  const until = Date.now() + 12_000;
  while (Date.now() < until) {
    if (await evaluate(code)) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out: ${code}; ${await evaluate("document.body.innerText.slice(0,3500)")}`);
}
async function click(selector: string) {
  await poll(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
  const point = await evaluate(
    `(() => { const e=document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect(); return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}; })()`,
  );
  window.focus();
  window.webContents.focus();
  window.webContents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...point });
  window.webContents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...point });
  await new Promise((resolve) => setTimeout(resolve, 70));
}
const tid = (id: string) => `[data-testid="${id}"]`;
async function fill(id: string, value: string) {
  await evaluate(
    `(() => { const e=document.querySelector(${JSON.stringify(tid(id))}); const p=e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(p,'value').set.call(e,${JSON.stringify(value)}); e.dispatchEvent(new Event('input',{bubbles:true})); })()`,
  );
}
async function escape() {
  window.webContents.sendInputEvent({ type: "keyDown", keyCode: "ESCAPE" });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode: "ESCAPE" });
  await new Promise((resolve) => setTimeout(resolve, 50));
}
const policy = async () => (await sandbox.get({ workspacePath: workspace })).effective.policy;
const savedMemory = async () => JSON.parse(await readFile(memoryPath, "utf8"));
async function open() {
  await window.loadFile(join(directory, "index.html"));
  await poll(
    "document.querySelector('main[data-ready=true]') && document.querySelector('[data-testid=settings-command-sandbox]')",
  );
}
async function chooseProfile(id: string) {
  // Control grouping: the picker now lives in the composer's Options popover.
  await click(tid("v4-composer-options"));
  await click(tid("v4-composer-permission-profile-trigger"));
  await click(tid(`v4-composer-permission-profile-item-${id}`));
}
async function run() {
  await mkdir(workspace, { recursive: true });
  await sandbox.set({
    scope: "project",
    workspacePath: workspace,
    policy: {
      mode: "read-only",
      network: "off",
      autoApprove: false,
      environment: { inherit: "core" },
    },
  });
  await writeFile(memoryPath, JSON.stringify({ "ssh:alpha": true, "ssh:beta": false }));
  await app.whenReady();
  Menu.setApplicationMenu(null);
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    const external = /^https?:|^wss?:/.test(details.url);
    if (external) externalRequests++;
    done({ cancel: external });
  });
  ipcMain.handle("policy-fixture", async (_event, method, input) => {
    if (method === "getSandbox") return sandbox.get(input);
    if (method === "setSandbox") {
      writes++;
      return sandbox.set(input);
    }
    if (method === "getMemory") return savedMemory();
    if (method === "setMemory") {
      assert.ok(input.identity === "ssh:alpha" || input.identity === "ssh:beta");
      assert.equal(typeof input.enabled, "boolean");
      memoryCommands.push(input);
      const state = { ...(await savedMemory()), [input.identity]: input.enabled };
      await writeFile(memoryPath, JSON.stringify(state));
      return state;
    }
    throw new Error("Unknown fixture request");
  });
  window = new BrowserWindow({
    width: 1150,
    height: 960,
    show: true,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      preload: join(directory, "preload.js"),
      additionalArguments: [`--fixture-workspace=${workspace}`],
    },
  });
  window.webContents.on("console-message", (event) => {
    if (event.level === "error") {
      errors.push(event.message);
      console.error(event.message);
    }
  });
  await open();
  await fill("settings-permission-profile-name", "Fixture Guardrails");
  await click(tid("settings-permission-profile-save-project"));
  await poll(
    "Boolean(document.querySelector('[data-testid=settings-permission-profile-apply-fixture-guardrails]'))",
  );
  assert.equal(
    (await sandbox.get()).settings.permissionProfiles?.["fixture-guardrails"]?.mode,
    "read-only",
  );
  const beforeApply = writes;
  await click(tid("settings-permission-profile-apply-workspace"));
  await poll("Boolean(document.querySelector('[data-testid=permission-profile-confirmation]'))");
  assert.equal(await evaluate("document.activeElement?.dataset.testid"), "permission-profile-keep");
  assert.equal(writes, beforeApply);
  await click(tid("permission-profile-keep"));
  assert.equal((await policy()).mode, "read-only");
  await click(tid("settings-permission-profile-apply-workspace"));
  await click(tid("permission-profile-confirm"));
  await poll(
    "document.querySelector('[data-testid=settings-permission-profile-project-source]')?.textContent.includes('Workspace')",
  );
  assert.equal((await policy()).mode, "workspace-write");
  assert.deepEqual((await policy()).environment, { inherit: "core" });
  await click(tid("settings-permission-profile-apply-fixture-guardrails"));
  assert.equal((await policy()).mode, "read-only");

  await chooseProfile("full-access");
  await poll("Boolean(document.querySelector('[data-testid=permission-profile-confirmation]'))");
  assert.equal(await evaluate("document.querySelector('#draft').textContent"), "null");
  await click(tid("permission-profile-keep"));
  assert.equal(await evaluate("document.querySelector('#mode').textContent"), "build");
  await chooseProfile("full-access");
  await click(tid("permission-profile-confirm"));
  await poll("document.querySelector('#mode').textContent === 'yolo'");
  assert.deepEqual(JSON.parse(await evaluate("document.querySelector('#draft').textContent")), {
    id: "full-access",
    allowWidening: true,
  });
  await writeFile(
    join(directory, "confirmed-profile.png"),
    (await window.webContents.capturePage()).toPNG(),
  );
  await click("#capture-draft");
  assert.equal(await evaluate("document.querySelector('#draft').textContent"), "null");
  assert.match(
    await evaluate(
      "document.querySelector('[data-testid=v4-composer-permission-profile-chip]').textContent",
    ),
    /Full access/,
  );
  await chooseProfile("fixture-guardrails");
  assert.deepEqual(JSON.parse(await evaluate("document.querySelector('#draft').textContent")), {
    id: "fixture-guardrails",
  });

  const envPrefix = "settings-command-sandbox-project-env-";
  await fill(`${envPrefix}include`, "BAD-NAME");
  await poll(`document.querySelector('${tid(`${envPrefix}include-save`)}').disabled`);
  assert.match(
    await evaluate(`document.querySelector('${tid(`${envPrefix}include-error`)}').textContent`),
    /BAD-NAME/,
  );
  for (const [field, value] of [
    ["include", "JAVA_HOME"],
    ["exclude", "DOCKER_*"],
    ["secretAllowlist", "FIXTURE_TOKEN"],
  ]) {
    await fill(`${envPrefix}${field}`, value!);
    await click(tid(`${envPrefix}${field}-save`));
  }
  await click(tid(`${envPrefix}inherit`));
  await poll(
    "Array.from(document.querySelectorAll('[role=option]')).some(e=>e.textContent==='None')",
  );
  await evaluate(
    "Array.from(document.querySelectorAll('[role=option]')).find(e=>e.textContent==='None').click()",
  );
  await poll(
    `document.querySelector('${tid(`${envPrefix}inherit`)}').textContent.includes('None')`,
  );
  const environment = (await policy()).environment;
  assert.deepEqual(environment, {
    inherit: "none",
    include: ["JAVA_HOME"],
    exclude: ["DOCKER_*"],
    secretAllowlist: ["FIXTURE_TOKEN"],
  });

  await click("#menu-beta");
  assert.equal(
    await evaluate(
      "document.querySelector('[data-testid=task-menu-task-memory]').getAttribute('aria-checked')",
    ),
    "false",
  );
  await click(tid("task-menu-task-memory"));
  assert.deepEqual(memoryCommands, [{ identity: "ssh:beta", enabled: true }]);
  await click("#close-pane");
  await click("#menu-alpha");
  assert.equal(
    await evaluate(
      "document.querySelector('[data-testid=task-menu-task-memory]').getAttribute('aria-checked')",
    ),
    "true",
  );
  await click(tid("task-menu-task-memory"));
  assert.deepEqual(memoryCommands, [
    { identity: "ssh:beta", enabled: true },
    { identity: "ssh:alpha", enabled: false },
  ]);
  assert.deepEqual(await savedMemory(), { "ssh:alpha": false, "ssh:beta": true });
  await open();
  assert.deepEqual((await policy()).environment, environment);
  assert.ok((await sandbox.get()).settings.permissionProfiles?.["fixture-guardrails"]);
  await click("#menu-alpha");
  assert.equal(
    await evaluate(
      "document.querySelector('[data-testid=task-menu-task-memory]').getAttribute('aria-checked')",
    ),
    "false",
  );
  await escape();
  await click("#menu-unavailable");
  assert.equal(
    await evaluate("Boolean(document.querySelector('[data-testid=task-menu-task-memory]'))"),
    false,
  );
  await escape();
  await click(tid("settings-permission-profile-delete-fixture-guardrails"));
  await click(tid("confirm-dialog-confirm"));
  await poll(
    "!document.querySelector('[data-testid=settings-permission-profile-delete-fixture-guardrails]')",
  );
  assert.equal(
    (await sandbox.get()).settings.permissionProfiles?.["fixture-guardrails"],
    undefined,
  );
  assert.equal(externalRequests, 0);
  assert.deepEqual(errors, []);
  await writeFile(join(directory, "final.png"), (await window.webContents.capturePage()).toPNG());
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify(
      {
        passed: true,
        electron: process.versions.electron,
        chromium: process.versions.chrome,
        surface:
          "Production CommandSandboxSection, V4ComposerPermissionProfilePicker, TaskMemoryMenuItem and useTaskMemoryControl",
        persistence:
          "Real createCommandSandboxSettingsAccess in disposable home; fixture session adapter for memory UI; real stdio runtime tested separately",
        namedProfileSavedReloadedDeleted: true,
        projectWideningCancellationAndConfirmation: true,
        safeChoiceFocused: true,
        projectEnvironmentPreserved: true,
        composerWideningCancellationAndConfirmation: true,
        confirmedDraftCarriesAllowWidening: true,
        draftResetAndExistingTaskChip: true,
        environmentInvalidPatternRejected: true,
        environment,
        memoryCommands,
        memoryCrossHostIdentityPreserved: true,
        splitPaneCleanupPreservesRemainingMenu: true,
        unavailableMemoryHidden: true,
        writes,
        externalRequests,
        limitations:
          "Isolated development renderer. Memory UI uses fixture session adapter; runtime effects/restart are separate real-agent test. No packaged full App, real provider or remote connection; capture/reset button is fixture-only, not createSession.",
      },
      null,
      2,
    ),
  );
}
run()
  .then(() => {
    clearTimeout(timer);
    app.exit(0);
  })
  .catch((error) => {
    clearTimeout(timer);
    console.error(error);
    app.exit(1);
  });
