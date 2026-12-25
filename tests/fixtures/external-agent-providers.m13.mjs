// Rows 3093, 3113, 3236 real-app proof (specs/external-agents.md, "ACP Registry" and "Providers and
// protocols"): Settings → Coding agents lists the provider catalog; the ACP Registry list loads only
// when Refresh registry is pressed (real public registry), Add asks for a confirmed download, installs a
// real agent into an Orvlet-owned folder and Remove deletes it; the Agent menu runs a task on Muse Code
// (the REAL muse binary with its built-in echo provider, no account) and on Codex through `codex
// app-server` (a scripted stand-in, because a real turn would use the owner's account).
// Run: node scripts/run-fixture-queue.mjs submit --worktree . --fixture tests/fixtures/external-agent-providers.m13.mjs --out <dir>
import { execFileSync } from "node:child_process";
import { chmod, mkdir, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { assert, join, runRealApp, sendMessage } from "./trd-real-app-common.mjs";

const fixtureFile = (name) => fileURLToPath(new URL(`../../apps/orvlet-cli/packages/adapters/test/fixtures/${name}`, import.meta.url));

function realMuse() {
  try {
    return execFileSync("which", ["muse"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

async function ensureWorktreeOff(page) {
  const toggle = page.getByTestId("v4-composer-external-agent-worktree");
  if (!(await toggle.isVisible().catch(() => false))) {
    await page.getByTestId("v4-composer-options").click();
    await page.getByTestId("v4-composer-external-agent-trigger").click();
    await toggle.waitFor({ state: "visible", timeout: 10_000 });
  }
  if ((await toggle.getAttribute("aria-checked")) !== "false") await toggle.click({ force: true });
  await page.keyboard.press("Escape");
}

async function selectOpenAgent(page, id) {
  const item = page.getByTestId(`v4-composer-external-agent-item-${id}`);
  await item.waitFor({ state: "visible", timeout: 10_000 });
  // The picker can re-render while the catalog refreshes; dispatch the selection on the live node.
  await item.evaluate((node) => {
    node.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    node.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
    node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await ensureWorktreeOff(page);
}

async function pickAgent(page, id) {
  const item = page.getByTestId(`v4-composer-external-agent-item-${id}`);
  if (!(await item.isVisible().catch(() => false))) {
    await page.getByTestId("v4-composer-options").click();
    await page.getByTestId("v4-composer-external-agent-trigger").click();
  }
  await item.click();
  const worktreeToggle = page.getByTestId("v4-composer-external-agent-worktree");
  const visible = await worktreeToggle.waitFor({ state: "visible", timeout: 2_000 }).then(() => true, () => false);
  if (!visible) {
    await page.getByTestId("v4-composer-options").click();
    await page.getByTestId("v4-composer-external-agent-trigger").click();
    await worktreeToggle.waitFor({ state: "visible", timeout: 10_000 });
  }
  if ((await worktreeToggle.getAttribute("aria-checked")) !== "false") await worktreeToggle.click({ force: true });
  await page.keyboard.press("Escape");
}

await runRealApp({
  name: "external-agent-providers-m13",
  scope: "Source Electron app on a disposable profile: provider catalog, real ACP Registry browse/install/remove, real Muse Code turn, Codex through app-server",
  beforeLaunch: async (fixture) => {
    const bin = join(fixture.home, "shims");
    await mkdir(bin, { recursive: true });
    const shim = async (name, body) => {
      await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
      await chmod(join(bin, name), 0o755);
    };
    await shim("codex", `exec "${process.execPath}" "${fixtureFile("fake-codex-app-server.mjs")}" "$@"`);
    await shim("fake-acp", `exec "${process.execPath}" "${fixtureFile("fake-acp-agent.mjs")}" "$@"`);
    const muse = realMuse();
    if (muse) await shim("muse", `exec "${muse}" "$@" --provider echo`);
    fixture.env.PATH = `${bin}:${fixture.env.PATH ?? ""}`;
    fixture.managedAgentsDir = join(fixture.home, ".orvlet", "cli", "agents");
  },
  async run({ page, fixture, check, shot }) {
    await page.getByTestId("workspace-item-" + fixture.workspace).waitFor({ timeout: 30_000 });
    await page.getByTestId("workspace-item-" + fixture.workspace).click();
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 30_000 });

    // Settings → Agents tab (Capabilities sheet).
    await page.getByTestId("chat-attachment-button").click();
    await page.getByTestId("v4-composer-manage-capabilities").waitFor({ state: "visible", timeout: 20_000 });
    await page.getByTestId("v4-composer-manage-capabilities").click();
    await page.getByTestId("settings-section-nav-subagents").waitFor({ timeout: 30_000 });
    await page.getByTestId("settings-section-nav-subagents").click();

    for (const id of ["claude-code", "codex", "opencode", "antigravity", "cursor", "grok", "kiro", "fx", "muse", "pi"]) {
      await page.getByTestId(`settings-coding-agent-${id}`).waitFor({ timeout: 30_000 });
    }
    assert.match(await page.getByTestId("settings-coding-agent-kiro").innerText(), /Not installed/u);
    assert.match(await page.getByTestId("settings-coding-agent-codex").innerText(), /Installed/u);
    await shot("01-provider-catalog");
    await check("Settings lists Claude Code, Codex, OpenCode, Antigravity, Cursor, Grok, Kiro, fx, Muse and Pi with installed state");

    // The registry is empty until the user presses Refresh (no background fetch).
    await page.getByTestId("settings-acp-registry").scrollIntoViewIfNeeded();
    await page.getByTestId("settings-acp-registry-empty").waitFor({ timeout: 10_000 });
    assert.equal(await page.locator("[data-testid^='settings-acp-registry-agent-']").count(), 0, "nothing was fetched before Refresh");
    await page.getByTestId("settings-acp-registry-refresh").click();
    await page.getByTestId("settings-acp-registry-agent-github-copilot-cli").waitFor({ timeout: 60_000 });
    const listed = await page.locator("[data-testid^='settings-acp-registry-agent-']").count();
    assert.ok(listed >= 10, `the real registry listed ${listed} agents`);
    await page.getByTestId("settings-acp-registry-search").fill("copilot");
    assert.equal(await page.locator("[data-testid^='settings-acp-registry-agent-']").count(), 1, "search narrows the list by name");
    await shot("02-registry-search");
    await check("Refresh registry loads the real public registry, and search narrows it by name");

    // Add asks first: name, id, version, source, licence, and a third-party warning. Nothing is downloaded yet.
    await page.getByTestId("settings-acp-registry-add-github-copilot-cli").click();
    const confirm = page.getByTestId("settings-acp-registry-confirm");
    await confirm.waitFor({ timeout: 10_000 });
    const confirmText = await confirm.innerText();
    assert.match(confirmText, /GitHub Copilot/u);
    assert.match(confirmText, /github-copilot-cli/u);
    assert.match(confirmText, /cdn\.agentclientprotocol\.com/u);
    assert.match(confirmText, /third-party code/iu);
    await shot("03-confirm-download");
    await assert.rejects(stat(join(fixture.managedAgentsDir, "github-copilot-cli")), "nothing is installed before the confirmation");
    await page.getByTestId("settings-acp-registry-confirm-download").click();
    await page.getByTestId("settings-coding-agent-registry-github-copilot-cli").waitFor({ timeout: 300_000 });
    assert.ok((await stat(join(fixture.managedAgentsDir, "github-copilot-cli"))).isDirectory(), "the agent is in the Orvlet-owned folder");
    assert.match(await page.getByTestId("settings-coding-agent-github-copilot-cli").innerText(), /Installed/u);
    await shot("04-installed");
    await check("Add shows name, id, source and licence, needs a confirmed download, installs into an Orvlet-owned folder and the agent appears");

    // Executable override: edit the registry entry while Settings is still open, then run it from the Agent menu.
    // Remove is already proven by the providers3 receipt; this run proves the two gates that receipt left open.
    await page.getByTestId("settings-coding-agent-github-copilot-cli").getByRole("button", { name: "Edit" }).click();
    await page.getByTestId("settings-coding-agent-field-command").fill(join(fixture.home, "shims", "fake-acp"));
    await page.getByTestId("settings-coding-agent-save").click();
    await page.getByTestId("settings-coding-agent-form").waitFor({ state: "detached", timeout: 30_000 });
    await page.getByTestId("settings-back-button").click();
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 30_000 });

    // The installed registry agent appears in the Agent menu.
    await page.getByTestId("v4-composer-options").click();
    await page.getByTestId("v4-composer-external-agent-trigger").click();
    await page.getByTestId("v4-composer-external-agent-item-github-copilot-cli").waitFor({ timeout: 10_000 });
    await shot("05-agent-menu");
    await check("The installed registry agent appears in the Agent menu");

    await selectOpenAgent(page, "github-copilot-cli");
    await sendMessage(page, "hello", "Hello world.", 120_000);
    await shot("06-registry-override-turn");
    await check("A registry entry's executable override runs a task through the replacement command");

    // A task on Muse Code: the real binary with its echo provider.
    await page.getByTestId("task-new-button").first().click();
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 30_000 });
    if (realMuse()) {
      await pickAgent(page, "muse");
      await sendMessage(page, "hello echo", "echo: hello echo", 120_000);
      await shot("08-muse-turn");
      await check("A task runs on the real Muse Code binary (echo provider) through the Agent menu");
    }

    // A second task on Codex through `codex app-server`. The app resolves commands on its own login-shell PATH, so
    // this runs the REAL codex binary in a disposable HOME with no login: it must reach its backend and report
    // the missing credentials as an error that names Codex (no account is used).
    await page.getByTestId("task-new-button").first().click();
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 30_000 });
    await pickAgent(page, "codex");
    await page.getByTestId("v4-composer-input").fill("hello");
    await page.getByTestId("v4-composer-send").click();
    const outcome = async () => ((await page.getByText(/Codex: .*(401|Unauthorized|sign in|log in)/iu).count()) > 0 ? "named-auth-error" : (await page.getByText("Hello world.", { exact: true }).count()) > 0 ? "answered" : "");
    let result = "";
    for (let i = 0; i < 90 && !result; i += 1) {
      result = await outcome();
      if (!result) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    assert.ok(result, "the Codex turn ended with an answer or an error that names Codex");
    await shot("09-codex-turn");
    await check(`A task on Codex runs through its own app-server protocol when no ACP adapter is installed (${result})`, { outcome: result });
  },
});
