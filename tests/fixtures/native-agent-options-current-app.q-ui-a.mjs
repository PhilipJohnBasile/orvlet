// Rows 3191 and 3115 real Electron run (lane q-ui-a): the task menu for native-protocol agents. Scripted Claude Code
// (stream-json) and Pi (RPC) peers stand in for the CLIs (their real catalogs are in receipts/row3095-20261109-q-ui-a/probe.json).
// Claude: fast mode, thinking and context variants appear only for a model whose catalog reports them, and reach the restart
// flags. Pi: models and thinking levels, folder trust (--approve only after the user chooses it), $skills, and extension
// dialogs answered in the composer.
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import { assert, join, readFile, runRealApp, waitFor, writeFile } from "./trd-real-app-common.mjs";

const fakeClaude = fileURLToPath(new URL("../../apps/orvlet-cli/packages/adapters/test/fixtures/fake-claude-stream.mjs", import.meta.url));
const acpPeer = fileURLToPath(new URL("../../apps/orvlet-cli/packages/bootstrap/test/fixtures/acp-options.row3095.mjs", import.meta.url));
const fakePi = fileURLToPath(new URL("../../apps/orvlet-cli/packages/adapters/test/fixtures/fake-pi-rpc.mjs", import.meta.url));
const composerOf = (page) => page.getByTestId("v4-composer-input").filter({ visible: true }).first();
async function newTask(page) {
  const button = page.getByTestId("conversation-new-task").filter({ visible: true }).first();
  if (await button.count()) await button.click();
  else await page.keyboard.press("Meta+n");
}
const select = (page, id) => page.getByTestId(`external-agent-option-select-${id}`);
const argvs = async (path) => (await readFile(path, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.argv).map((m) => m.argv);
const prompts = async (path) => (await readFile(path, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.type === "prompt").map((m) => m.message);
async function send(page, text) {
  await composerOf(page).fill(text);
  await composerOf(page).press("Escape");
  await page.getByTestId("v4-composer-send").filter({ visible: true }).first().click();
}
async function chooseAgent(page, id) {
  const trigger = page.getByTestId("v4-composer-external-agent-trigger").filter({ visible: true }).first();
  const item = page.getByTestId(`v4-composer-external-agent-item-${id}`);
  for (let attempt = 0; attempt < 8 && !(await item.isVisible().catch(() => false)); attempt += 1) {
    if (!(await trigger.count())) await page.getByTestId("v4-composer-options").click().catch(() => {});
    await trigger.click({ timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(400);
  }
  await item.click();
  const worktree = page.getByTestId("v4-composer-external-agent-worktree");
  if (!(await worktree.isVisible().catch(() => false))) {
    if (!(await trigger.count())) await page.getByTestId("v4-composer-options").click().catch(() => {});
    await trigger.click({ timeout: 4000 }).catch(() => {});
  }
  if (await worktree.isVisible().catch(() => false) && (await worktree.getAttribute("aria-checked")) !== "false") await worktree.click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
}
const optionIds = (page) => page.locator('[data-testid^="external-agent-option-select-"]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-testid").replace("external-agent-option-select-", "")));

await runRealApp({
  name: "native-agent-options-q-ui-a",
  settings: { confirmQuitWhileRunning: false },
  files: { ".pi/settings.json": "{}\n" },
  scope: "Source Electron: native-protocol agent menus (Claude fast mode / thinking / context, Pi models / thinking / trust / skills / dialogs); scripted stdio peers, no genuine provider",
  async beforeLaunch(fixture) {
    const dir = join(fixture.home, ".orvlet", "cli");
    await mkdir(dir, { recursive: true });
    // A new task started from the sidebar runs in the default folder: it gets its own .pi entry too.
    await mkdir(join(fixture.home, ".orvlet/workspace/default/.pi"), { recursive: true });
    await writeFile(join(fixture.home, ".orvlet/workspace/default/.pi/settings.json"), "{}\n");
    await writeFile(join(fixture.home, "claude.jsonl"), "");
    await writeFile(join(fixture.home, "pi.jsonl"), "");
    await writeFile(join(fixture.home, "acp.jsonl"), "");
    await writeFile(join(dir, "external-agents.json"), JSON.stringify({ version: 1, agents: [
      { id: "qa-claude", title: "QA Claude", command: process.execPath, args: [fakeClaude], protocol: "claude-stream-json", envValues: { FAKE_CLAUDE_LOG: join(fixture.home, "claude.jsonl") } },
      { id: "qa-acp", title: "QA ACP", command: process.execPath, args: [acpPeer, join(fixture.home, "acp.jsonl")] },
      ...(process.env.Q_FX_PATH ? [{ id: "qa-fx", title: "QA fx", command: process.env.Q_FX_PATH, args: ["acp"], envValues: { AI_GATEWAY_API_KEY: "decoy-not-a-real-key" } }] : []),
      ...(process.env.Q_KIRO_PATH ? [{ id: "qa-kiro", title: "QA Kiro", command: process.env.Q_KIRO_PATH, args: ["acp", "--agent-engine=v3"] }] : []),
      { id: "qa-pi", title: "QA Pi", command: process.execPath, args: [fakePi], protocol: "pi-rpc", envValues: { FAKE_PI_LOG: join(fixture.home, "pi.jsonl") } },
    ] }));
  },
  async run({ page, fixture, directory, report, check }) {
    const claudeLog = join(fixture.home, "claude.jsonl");
    const piLog = join(fixture.home, "pi.jsonl");
    await composerOf(page).waitFor({ timeout: 60000 });

    // ---- Claude Code: row 3191 ----
    await chooseAgent(page, "qa-claude");
    await send(page, "hello claude");
    await page.getByTestId("external-agent-options").waitFor({ timeout: 90000 });
    assert.deepEqual(await optionIds(page), ["model", "effort", "fast", "thinking"]);
    assert.equal(await select(page, "fast").inputValue(), "off");
    assert.deepEqual(await select(page, "thinking").locator("option").allTextContents(), ["Adaptive"]);
    await page.screenshot({ path: join(directory, "01-claude-menu.png") });
    await check("Claude's menu shows model, effort, fast mode and thinking, from the tool's own catalog (thinking Off absent: the model does not support it)");
    await select(page, "fast").selectOption("on");
    await send(page, "second");
    await waitFor(async () => (await argvs(claudeLog)).some((a) => a.includes("--settings") && a[a.indexOf("--settings") + 1] === '{"fastMode":true}'), "Claude restarted with fast mode on", 60000);
    await waitFor(async () => (await select(page, "fast").inputValue()) === "on", "the tool's own fast_mode_state reads on", 60000);
    await check("Fast mode on reached Claude as --settings {fastMode:true} and the tool reported fast_mode_state on");
    await select(page, "model").selectOption("sonnet");
    await send(page, "third");
    await waitFor(async () => (await optionIds(page)).join(",") === "model,thinking,context", "controls follow the selected model", 60000);
    assert.deepEqual(await select(page, "thinking").locator("option").allTextContents(), ["Adaptive", "Off"]);
    await page.screenshot({ path: join(directory, "02-claude-sonnet-menu.png") });
    await check("For another model, only the controls its catalog entry reports remain (thinking incl. Off, context variants; no effort, no fast mode)");
    await select(page, "context").selectOption("sonnet[1m]");
    await send(page, "fourth");
    await waitFor(async () => (await argvs(claudeLog)).some((a) => a[a.indexOf("--model") + 1] === "sonnet[1m]"), "Claude restarted with the context variant", 60000);
    await check("A context variant reached Claude as --model sonnet[1m]");

    // ---- Pi: row 3115 (a new task) ----
    await newTask(page);
    await composerOf(page).waitFor({ timeout: 30000 });
    await chooseAgent(page, "qa-pi");
    await send(page, "$review the diff");
    await page.getByText("skill ran: /skill:review the diff", { exact: false }).first().waitFor({ timeout: 90000 });
    assert.ok((await prompts(piLog)).includes("/skill:review the diff"));
    await check("A leading $review reached Pi as /skill:review (Pi's own skill, listed from get_commands)");
    await page.getByTestId("external-agent-options").waitFor({ timeout: 60000 });
    report.piWorkspace = fixture.workspace;
    report.piStarts = (await readFile(piLog, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.argv).map((m) => m.cwd);
    assert.deepEqual(await optionIds(page), ["model", "thinking", "trust"], `Pi ran in ${JSON.stringify(report.piStarts)}, workspace ${fixture.workspace}`);
    assert.equal(await select(page, "model").inputValue(), "acme/deep-2");
    assert.deepEqual(await select(page, "thinking").locator("option").allTextContents(), ["low", "medium", "high"]);
    assert.equal(await select(page, "trust").inputValue(), "ignore", "the folder starts untrusted");
    // The folder-trust notice is a turn-level notice outside the collapsed "Worked for" group: visible without expanding anything.
    await page.getByText(/not trusted/u).filter({ visible: true }).first().waitFor({ timeout: 15000 });
    assert.ok((await page.getByText("Worked for").count()) === 0 || (await page.getByText(/not trusted/u).filter({ visible: true }).count()) > 0, "the folder-trust notice is visible without opening the work group");
    await page.screenshot({ path: join(directory, "03b-pi-trust-notice.png") });
    await page.screenshot({ path: join(directory, "03-pi-menu.png") });
    await check("Pi's menu shows its models, thinking levels and Folder trust, with the untrusted-folder notice");
    await select(page, "model").selectOption("acme/fast-1");
    await waitFor(async () => (await optionIds(page)).join(",") === "model,trust", "a model without reasoning drops the thinking control", 30000);
    assert.equal((await argvs(piLog)).every((a) => !a.includes("--approve")), true, "no --approve before the user chose it");
    await select(page, "model").selectOption("acme/deep-2");
    await select(page, "trust").selectOption("approve");
    await send(page, "after trust");
    await waitFor(async () => (await argvs(piLog)).some((a) => a.includes("--approve")), "Pi restarted with --approve", 60000);
    await check("Choosing Trust this folder restarted Pi with --approve; before that Orvlet never passed it");

    await send(page, "dialogs");
    const heading = page.getByText("Question from agent", { exact: false }).filter({ visible: true }).first();
    await heading.waitFor({ timeout: 60000 });
    await page.getByRole("radio", { name: "blue" }).click();
    await page.getByRole("button", { name: "Submit", exact: true }).click();
    await page.getByText("Name it", { exact: false }).filter({ visible: true }).first().waitFor({ timeout: 60000 });
    await page.getByRole("textbox", { name: /Name it/u }).fill("Ada");
    await page.getByRole("button", { name: "Submit", exact: true }).click();
    await page.getByText("picked blue, typed Ada", { exact: false }).first().waitFor({ timeout: 60000 });
    await page.screenshot({ path: join(directory, "04-pi-dialogs.png") });
    await check("Pi's select and input dialogs were asked in the composer and the answers reached Pi");
    // ---- Row 3095: load an ACP agent's models and options before the first message ----
    const acpLog = join(fixture.home, "acp.jsonl");
    const acpMethods = async () => (await readFile(acpLog, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    await newTask(page);
    await composerOf(page).waitFor({ timeout: 30000 });
    await chooseAgent(page, "qa-acp");
    await page.getByTestId("external-agent-load-options-button").click();
    await page.getByTestId("external-agent-options").waitFor({ timeout: 90000 });
    assert.deepEqual([...(await optionIds(page))].sort(), ["effort", "mode", "model"]);
    assert.equal((await acpMethods()).some((m) => m.method === "session/prompt"), false, "no prompt was sent to load the menu");
    await page.screenshot({ path: join(directory, "05-acp-load-before-first-message.png") });
    await check("Load models and options showed the agent's menu before any message, with no prompt sent");
    await select(page, "model").selectOption("beta");
    await waitFor(async () => (await acpMethods()).some((m) => m.method === "session/set_model" && m.params.modelId === "beta"), "set_model beta before the first message", 30000);
    await send(page, "ROW3095 first");
    await page.getByText("state:model=beta;mode=build;effort=medium", { exact: false }).first().waitFor({ timeout: 90000 });
    const methods = await acpMethods();
    assert.equal(methods.filter((m) => m.method === "session/new").length, 1, "the first message used the loaded session");
    assert.equal(new Set(methods.map((m) => m.pid)).size, 1, "one agent process served the menu and the first message");
    await check("The choice made before the first message was in force for it (model=beta) and the same agent process and session served both");
    // ---- Rows 3112 / 3111 / 3095: the real fx and Kiro CLIs, fetched into an isolated folder, no account ----
    if (process.env.Q_FX_PATH) {
      await newTask(page);
      await composerOf(page).waitFor({ timeout: 30000 });
      await chooseAgent(page, "qa-fx");
      await page.getByTestId("external-agent-load-options-button").click();
      await page.getByTestId("external-agent-options").waitFor({ timeout: 120000 });
      const ids = await optionIds(page);
      assert.deepEqual(ids, ["provider", "model", "mode", "effort"]);
      const modelCount = await select(page, "model").locator("option").count();
      assert.ok(modelCount > 100, `fx's own catalog is listed (${modelCount} models)`);
      const modes = await select(page, "mode").locator("option").allTextContents();
      const efforts = await select(page, "effort").locator("option").allTextContents();
      await page.screenshot({ path: join(directory, "06-fx-real-menu.png") });
      await check("The real fx lists its models, modes and Effort in the menu before any message, with no account (decoy gateway key)", { modelCount, modes, efforts });
      const currentEffort = await select(page, "effort").locator("option:checked").textContent();
      const target = efforts.find((e) => e !== currentEffort) ?? efforts[0];
      await select(page, "effort").selectOption({ label: target });
      await waitFor(async () => (await select(page, "effort").locator("option:checked").textContent()) === target, "fx confirmed the Effort change", 30000);
      await check("A change to Effort was sent to the real fx and the agent's own answer is shown", { effort: target });
      report.fx = { modelCount, modes, efforts, effort: target };
    }
    if (process.env.Q_KIRO_PATH) {
      await newTask(page);
      await composerOf(page).waitFor({ timeout: 30000 });
      await chooseAgent(page, "qa-kiro");
      await page.getByTestId("external-agent-load-options-button").click();
      await page.getByText(/needs you to sign in/u).first().waitFor({ timeout: 120000 });
      await page.screenshot({ path: join(directory, "07-kiro-real-signin.png") });
      await check("The real Kiro CLI started over ACP and, with no account, Orvlet reported that it needs you to sign in; no message was sent");
    }
    report.argvClaude = await argvs(claudeLog);
    report.argvPi = await argvs(piLog);
  },
});
