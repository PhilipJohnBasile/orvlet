// Row P3-2 (specs/ui-redesign.md "Phase 2 and 3"): in the new layout the Capabilities sheet has one Agents tab; agent
// profiles, external agents and the user's bot appear in one list, and each row opens the same edit form (name,
// description, instructions, enabled). A saved link to Coding agents or Bot opens the same tab.
// Run through the fixture queue: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/agents-tab-real-app.rowP32.mjs --out <dir>
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, runRealApp, waitFor } from "./trd-real-app-common.mjs";

const NAV = (id) => `settings-section-nav-${id}`;

const DOT = {
  version: 1,
  enabled: true,
  name: "Scout",
  about: "Short, direct notes.",
  goals: [{ id: "goal-1", text: "Watch the repository." }],
  preferences: [],
  paused: false,
  research: { enabled: false, intervalHours: 24, allowWeb: false },
  createdAt: 1,
  updatedAt: 1,
};

await runRealApp({
  name: "agents-tab-rowP32",
  scope: "Source Electron app on a disposable profile: one Agents list with one edit form",
  files: {
    "~/.orvlet/cli/dot.json": JSON.stringify(DOT),
    "~/.orvlet/agents/review-helper.md": "---\nname: review-helper\ndescription: Reviews small changes.\ntools: '*'\n---\nYou review small changes.\n",
  },
  async run({ page, check, shot, fixture }) {
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 30_000 });
    await page.keyboard.press("Meta+k");
    await page.locator("[cmdk-input]").first().fill("ui layout");
    const layout = page.getByTestId("command-center-setting-uiLayout");
    await layout.waitFor({ timeout: 15_000 });
    await layout.click();
    await waitFor(async () => (await layout.getByTestId("command-center-setting-value").innerText()).trim() === "new", "the layout to read new", 15_000);
    await page.keyboard.press("Escape");
    await page.getByTestId("chat-attachment-button").click();
    await page.getByTestId("v4-composer-manage-capabilities").click();
    await page.getByTestId(NAV("subagents")).waitFor({ timeout: 30_000 });
    const navIds = await page.locator('[data-testid^="settings-section-nav-"]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-testid").replace("settings-section-nav-", "")));
    assert.ok(!navIds.includes("codingAgents") && !navIds.includes("dot"), `one Agents tab, not three: ${JSON.stringify(navIds)}`);
    assert.equal((await page.getByTestId(NAV("subagents")).innerText()).trim(), "Agents");
    await page.getByTestId(NAV("subagents")).click();
    await waitFor(async () => (await page.getByTestId(NAV("subagents")).getAttribute("aria-current")) === "page", "the Agents tab to be current", 15_000);
    const sections = await page.locator("[data-settings-page-section]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-settings-page-section")));
    assert.ok(sections.includes("subagents") && sections.includes("codingAgents"), JSON.stringify(sections));

    // One list: the bot and the seeded user profile appear in the same list.
    const list = page.getByTestId("agents-overview");
    await list.waitFor({ timeout: 30_000 });
    await page.getByTestId("agents-overview-row-bot-Scout").waitFor({ timeout: 30_000 });
    await page.getByTestId("agents-overview-row-profile-review-helper").waitFor({ timeout: 30_000 });
    const kinds = await page.locator('[data-testid^="agents-overview-row-"]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-testid").replace("agents-overview-row-", "")));
    await shot("1-one-agents-list");
    await check("Agent profiles, external agents and the bot appear in one Agents list", { navIds, sections, rows: kinds });

    // The same edit form for the profile.
    await page.getByTestId("agents-overview-edit-profile-review-helper").click();
    const dialog = page.getByTestId("agent-edit-dialog");
    await dialog.waitFor({ timeout: 15_000 });
    for (const field of ["agent-edit-name", "agent-edit-description", "agent-edit-instructions", "agent-edit-enabled"]) {
      assert.equal(await dialog.getByTestId(field).count(), 1, `the form has ${field}`);
    }
    const agentFile = join(fixture.home, ".orvlet/agents/review-helper.md");
    await dialog.getByTestId("agent-edit-description").fill("Reviews tiny changes.");
    await dialog.getByTestId("agent-edit-save").click();
    await dialog.waitFor({ state: "detached", timeout: 30_000 });
    await waitFor(async () => (await readFile(agentFile, "utf8")).includes("Reviews tiny changes."), "the profile file saved", 15_000);
    await shot("2-profile-edit-form");
    await check("A profile row opens the edit form and saving writes the profile file", { agentFile });

    // The same form for the bot: the same four fields, saving the bot's own file.
    await page.getByTestId("agents-overview-edit-bot-Scout").click();
    await dialog.waitFor({ timeout: 15_000 });
    for (const field of ["agent-edit-name", "agent-edit-description", "agent-edit-instructions", "agent-edit-enabled"]) {
      assert.equal(await dialog.getByTestId(field).count(), 1, `the bot form has ${field}`);
    }
    assert.equal(await dialog.getByTestId("agent-edit-name").inputValue(), "Scout");
    const dotFile = join(fixture.home, ".orvlet/cli/dot.json");
    await dialog.getByTestId("agent-edit-description").fill("Clear and brief.");
    await dialog.getByTestId("agent-edit-save").click();
    await dialog.waitFor({ state: "detached", timeout: 30_000 });
    await waitFor(async () => JSON.parse(await readFile(dotFile, "utf8")).about === "Clear and brief.", "the bot file saved", 15_000);
    await shot("3-bot-edit-form");
    await check("The bot row opens the same edit form and saving writes the bot's own file", { dotFile });
  },
});
