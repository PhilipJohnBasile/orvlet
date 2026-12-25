import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, BrowserWindow, ipcMain, Menu, session } from "electron";
import { createCommandSandboxSettingsAccess } from "../../packages/services/src/system/commandSandboxSettings.js";

const directory = process.env.ORVLET_POLICY_FIXTURE_DIR!;
const workspace = join(directory, "workspace");
const filePath = join(process.env.HOME!, ".orvlet/cli/command-sandbox.json");
const sandbox = createCommandSandboxSettingsAccess({ settingsPath: filePath });
app.setPath("userData", join(directory, "userData"));
app.disableHardwareAcceleration();
let window: BrowserWindow,
  writes = 0,
  externalRequests = 0;
const errors: string[] = [];
const receipt: Record<string, unknown> = { directory, assertions: [] };
const timer = setTimeout(() => app.exit(1), 90_000);
const evaluate = (code: string) => window.webContents.executeJavaScript(code);
const tid = (id: string) => `[data-testid="${id}"]`;
const prefix = "settings-command-sandbox-project-env-set";
async function poll(code: string) {
  const until = Date.now() + 12_000;
  while (Date.now() < until) {
    if (await evaluate(code)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out: ${code}`);
}
async function click(id: string) {
  const selector = tid(id);
  await poll(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
  const point = await evaluate(
    `(() => { const e=document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect(); return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}; })()`,
  );
  window.focus();
  window.webContents.focus();
  window.webContents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...point });
  window.webContents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...point });
  await new Promise((resolve) => setTimeout(resolve, 60));
}
async function fill(id: string, value: string) {
  await evaluate(
    `(() => { const e=document.querySelector(${JSON.stringify(tid(id))}); const p=e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(p,'value').set.call(e,${JSON.stringify(value)}); e.dispatchEvent(new Event('input',{bubbles:true})); })()`,
  );
}
async function open() {
  await window.loadFile(join(directory, "index.html"));
  await poll(`Boolean(document.querySelector(${JSON.stringify(tid(prefix + "-add"))}))`);
}
async function mapEditor(which: string, values: Record<string, string>) {
  let index = 0;
  for (const [name, value] of Object.entries(values)) {
    await click(`${which}-add`);
    await fill(`${which}-name-${index}`, name);
    await fill(`${which}-value-${index}`, value);
    index++;
  }
  await click(`${which}-save`);
  await poll(`document.querySelector(${JSON.stringify(tid(which + "-save"))})?.disabled === true`);
}
function residentSpawnProof() {
  const child = spawn(
    process.env.ORVLET_FIXTURE_NODE!,
    [
      "--import",
      "tsx",
      "tests/fixtures/shell-environment-set-spawn.ts",
      filePath,
      workspace,
      "--resident",
    ],
    {
      cwd: process.env.ORVLET_FIXTURE_REPO,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let errorText = "";
  child.stderr.on("data", (data) => {
    errorText = (errorText + data).slice(-8000);
  });
  child.stdout.on("data", () => {});
  let failPending: ((error: Error) => void) | undefined;
  const exited = new Promise<void>((resolveDone, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolveDone();
      else reject(new Error(`Spawn proof failed ${code}: ${errorText}`));
    });
  });
  void exited.catch((error: Error) => failPending?.(error));
  const timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
  return {
    pid: child.pid,
    async next(name: string) {
      return new Promise<Record<string, Record<string, unknown>>>((resolveDone, reject) => {
        failPending = reject;
        child.once("message", (message: { result: Record<string, Record<string, unknown>> }) => {
          failPending = undefined;
          resolveDone(message.result);
        });
        child.send({ output: join(directory, `${name}.json`) });
      });
    },
    async close() {
      try {
        if (child.connected) child.send({ close: true });
        await exited;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
let resident: ReturnType<typeof residentSpawnProof> | undefined;

async function run() {
  await mkdir(workspace, { recursive: true });
  await sandbox.set({
    scope: "project",
    workspacePath: workspace,
    policy: {
      mode: "full-access",
      network: "on",
      autoApprove: false,
      environment: { inherit: "core", exclude: ["DROP_ME", "POLICY_VALUE", "POLICY_TOKEN"] },
    },
  });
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
    throw new Error("Unknown fixture request");
  });
  window = new BrowserWindow({
    width: 1180,
    height: 950,
    show: true,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      preload: join(directory, "preload.js"),
      additionalArguments: [`--fixture-workspace=${workspace}`],
    },
  });
  window.webContents.on("console-message", (event) => {
    if (event.level === "error") errors.push(event.message);
  });
  await open();
  await click(`${prefix}-add`);
  await fill(`${prefix}-name-0`, "ORVLET_RUNTIME_ENV");
  await fill(`${prefix}-value-0`, "never-written");
  await poll(`Boolean(document.querySelector(${JSON.stringify(tid(prefix + "-error"))}))`);
  assert.equal(
    await evaluate(`document.querySelector(${JSON.stringify(tid(prefix + "-save"))}).disabled`),
    true,
  );
  assert.equal(writes, 0);
  await click(`${prefix}-remove-0`);
  const literals = {
    POLICY_VALUE: " literal $HOME ${USER} $(not-executed)\nsecond line ",
    POLICY_TOKEN: "fixture-explicit",
    EMPTY_LITERAL: "",
  };
  await mapEditor(prefix, literals);
  assert.deepEqual(
    (await sandbox.get({ workspacePath: workspace })).effective.policy.environment?.set,
    literals,
  );
  await mapEditor("settings-command-sandbox-default-env-set", { POLICY_VALUE: "default-value" });
  assert.equal(
    (await sandbox.get()).settings.default?.environment?.set?.POLICY_VALUE,
    "default-value",
  );
  resident = residentSpawnProof();
  const first = await resident.next("first-spawn");
  assert.equal(first.default.POLICY_VALUE, "default-value");
  for (const key of ["shell", "process", "terminalValues"])
    assert.deepEqual(first[key], { ...literals, DROP_ME: "<unset>", CALL_VALUE: "<unset>" });
  assert.deepEqual(first.override, {
    POLICY_VALUE: "per-call",
    POLICY_TOKEN: "<unset>",
    EMPTY_LITERAL: "",
    DROP_ME: "<unset>",
    CALL_VALUE: "explicit",
  });
  assert.deepEqual(first.mcp, {
    ...literals,
    POLICY_VALUE: "mcp-override",
    DROP_ME: "<unset>",
    CALL_VALUE: "mcp-explicit",
  });
  await open();
  assert.equal(
    await evaluate(`document.querySelector(${JSON.stringify(tid(prefix + "-value-0"))}).value`),
    literals.POLICY_VALUE,
  );
  const previous = await readFile(filePath, "utf8");
  await fill(`${prefix}-name-1`, "POLICY_VALUE");
  assert.equal(
    await evaluate(`document.querySelector(${JSON.stringify(tid(prefix + "-save"))}).disabled`),
    true,
  );
  assert.equal(await readFile(filePath, "utf8"), previous);
  await fill(`${prefix}-name-1`, "POLICY_TOKEN");
  await fill(`${prefix}-value-0`, "saved-after-reopen");
  await click(`${prefix}-save`);
  const second = await resident.next("second-spawn");
  assert.equal(second.default.POLICY_VALUE, "default-value");
  receipt.residentAdapterProcessId = resident.pid;
  await resident.close();
  resident = undefined;
  for (const key of ["shell", "process", "terminalValues"])
    assert.equal(second[key].POLICY_VALUE, "saved-after-reopen");
  for (let index = 2; index >= 0; index--) await click(`${prefix}-remove-${index}`);
  await click(`${prefix}-save`);
  assert.equal(
    (await sandbox.get({ workspacePath: workspace })).effective.policy.environment?.set,
    undefined,
  );
  assert.deepEqual(
    (await sandbox.get({ workspacePath: workspace })).effective.policy.environment?.exclude,
    ["DROP_ME", "POLICY_VALUE", "POLICY_TOKEN"],
  );
  assert.equal(
    (await sandbox.get()).settings.default?.environment?.set?.POLICY_VALUE,
    "default-value",
  );
  assert.equal(externalRequests, 0);
  assert.deepEqual(errors, []);
  receipt.passed = true;
  receipt.first = first;
  receipt.second = second;
  receipt.writes = writes;
  receipt.assertions = [
    "Actual Settings project/default set maps save through the real settings service",
    "Reserved and duplicate names refuse without writes",
    "Real Bash, hook-style argv, node-pty and stdio MCP receive exact literal values from that saved file",
    "Per-call unset/set and MCP env override policy; excluded inheritance remains excluded",
    "Reopen restores exact multiline/empty values; the same resident adapters read the changed saved policy on next spawn",
    "An unscoped execution adapter receives the separately saved default set map",
    "Removing all set rows preserves other project fields and the default policy",
  ];
}
void run()
  .catch((error) => {
    receipt.passed = false;
    receipt.error = String(error);
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    clearTimeout(timer);
    await resident?.close().catch((error) => {
      receipt.cleanupError = String(error);
      receipt.passed = false;
    });
    await writeFile(join(directory, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
    window?.destroy();
    app.exit(receipt.passed ? 0 : 1);
  });
