/* eslint-disable max-lines -- One real-app acceptance run for eight rows; the restart phase reuses the first launch's profile and state. */
// Real-app acceptance for specs/composer-v508-draft-history-quote-paste.md, the ghost-text next
// prompt (specs/prompt-suggestions.md), the announcements and the desktop leader key
// (specs/keyboard-navigation.md): rows 1649, 1651, 1652, 1663, 1664, 1671, 1680, 1684. The built
// desktop app in a disposable HOME with --use-mock-keychain, voice/computer use/companion off and a
// scripted OpenAI-compatible model on 127.0.0.1; a second launch reuses the same profile (restart).
// The system clipboard is used for the paste checks and its previous text is restored.
// Run: lane.sh app <who> -- pnpm exec tsx tests/composer-v508-real-app.electron.mjs --out <dir>
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";
import { helpers as pageHelpers, lastUserText, showSelectionMenu, waitUntil } from "./fixtures/composer-v508-helpers.mjs";

const outArg = process.argv.indexOf("--out");
const output = outArg > 0 ? process.argv[outArg + 1] : "/tmp/orvlet-composer-v508";
await mkdir(output, { recursive: true });
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
// Names that no built-in slash command shares.
const SKILLS = ["fxalpha", "fxbravo", "fxcharlie", "fxdelta", "fxecho", "fxfoxtrot"];
const QUOTE_REPLY = "The **answer** is `forty-two`, see [the docs](https://example.com/docs). It came from the fixture.";

const report = { rows: [1649, 1651, 1652, 1663, 1664, 1671, 1680, 1684], checks: [], errors: [], screenshots: [] };
let holdGate = null;
let planCalled = false;
const skillCalls = new Set();
const model = await startScriptedModel((text, body, offersTools) => {
  // A prompt-token count that grows with the request, so the context meter moves (row 1651).
  const promptTokens = Math.max(1, Math.ceil(text.length / 4));
  const usage = { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 };
  if (!offersTools) {
    // The next-prompt suggestion request (row 1664) and task titles.
    if (text.includes("likely next prompt")) return { text: "Run the tests again" };
    if (text.includes("second task hello")) return { text: "Second task" };
    return { text: "Fixture title" };
  }
  const user = lastUserText(body);
  const toolNames = (body.tools ?? []).map((tool) => tool?.function?.name ?? tool?.name);
  if (user.includes("PLAN-SOURCE") && !planCalled) {
    planCalled = true;
    report.planToolOffered = toolNames.includes("ExitPlanMode");
    return { toolCall: { id: "plan-1", name: "ExitPlanMode", arguments: { plan: "1. Read the code\n2. Fix the bug" } }, usage };
  }
  if (user.includes("HOLD-REPLY") && holdGate) return holdGate.promise.then(() => ({ text: "Held reply.", usage }));
  // Each mentioned skill is loaded by its own Skill call, in order (row 1651).
  const mentioned = [...user.matchAll(/\[\$(fx[a-z]+)\]/gu)].map((match) => match[1]);
  for (const name of mentioned) {
    const key = `${user}\u0000${name}`;
    if (!text.includes(`Fixture instructions for ${name}`) && !skillCalls.has(key)) {
      skillCalls.add(key);
      return { toolCall: { id: `skill-${name}-${skillCalls.size}`, name: "Skill", arguments: { skill: name } }, usage };
    }
  }
  if (mentioned.length > 0) return { text: `Skills loaded: ${mentioned.join(", ")}.`, usage };
  if (user.includes("QUOTE-SOURCE")) return { text: QUOTE_REPLY, usage };
  if (user.includes("second task hello")) return { text: "Second task reply.", usage };
  return { text: "Fixture reply.", usage };
});
const check = (name, details = {}) => {
  report.checks.push({ name, passed: true, ...details });
  console.log(`PASS ${name}`);
};
const SETTING = {
  chromiumHardwareAcceleration: false,
  settingsSyncFirstRunPromptHandled: true,
  computerUseEnabled: false,
  browserUseChromeEnabled: false,
  voiceInputEnabled: false,
  voiceWakeWordEnabled: false,
  voiceModeGlobalShortcutEnabled: false,
  globalDictationShortcutEnabled: false,
  voiceScreenContextEnabled: false,
  companionPetEnabled: false,
  orvletEngineKeepRunning: false,
  promptSuggestions: { nextPrompt: true },
};
let desktop;
let restoreClipboard = async () => {};
const suggestionRequests = () => model.requests.filter((r) => !r.offersTools && r.text.includes("likely next prompt")).length;
const turns = () => model.requests.filter((request) => request.offersTools).length;
try {
  // A known context window so the composer shows the context meter; the full prompt profile offers
  // the Skill and ExitPlanMode tools.
  const fixture = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  for (const name of [...SKILLS, "fxgolf"]) {
    const dir = join(fixture.workspace, ".orvlet", "skills", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture skill ${name}.\n---\n\nFixture instructions for ${name}.\n`);
  }
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      ...SETTING,
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  const launch = (name) =>
    launchDesktop({
      modelPort: model.port,
      executablePath: process.env.ORVLET_PACKAGED_EXECUTABLE,
      name,
      reuseFixture: fixture,
      watchdogMs: 900_000,
      extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" },
    });
  desktop = await launch("composer-v508");
  let { page, app } = desktop;
  let h = pageHelpers(page, { output, report, home: desktop.home });
  const { input } = h;
  // Row 1652: every text the two live regions are given, recorded as it is set.
  await page.evaluate(() => {
    window.__orvletLiveLog = [];
    const seen = new WeakSet();
    const watch = (region) => {
      if (seen.has(region)) return;
      seen.add(region);
      new MutationObserver(() => {
        const text = region.textContent ?? "";
        if (text) window.__orvletLiveLog.push({ politeness: region.getAttribute("data-orvlet-live-region"), text, at: Date.now() });
      }).observe(region, { childList: true, characterData: true, subtree: true });
    };
    document.querySelectorAll("[data-orvlet-live-region]").forEach(watch);
    new MutationObserver(() => document.querySelectorAll("[data-orvlet-live-region]").forEach(watch)).observe(document.body, { childList: true });
  });
  const liveLog = () => page.evaluate(() => window.__orvletLiveLog.map((entry) => `${entry.politeness}: ${entry.text}`));
  const saved = await app.evaluate(({ clipboard }) => clipboard.readText());
  restoreClipboard = async () => {
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), saved);
  };

  // ---- Row 1664: the next-prompt ghost text (the scripted model is on loopback, so it is local).
  const ghost = page.getByTestId("composer-ghost-suggestion");
  await h.send("hello there", "Fixture reply.");
  const chipOrGhost = await Promise.race([
    ghost.waitFor({ timeout: 45_000 }).then(() => "ghost"),
    page.getByTestId("next-prompt-suggestion").waitFor({ timeout: 45_000 }).then(() => "chip-only"),
  ]).catch(() => "none");
  report.ghostProbe = { result: chipOrGhost, suggestionRequests: suggestionRequests() };
  if (chipOrGhost !== "ghost") throw new Error(`ghost text not shown: ${JSON.stringify(report.ghostProbe)}`);
  assert.match(await ghost.innerText(), /Run the tests again/u);
  await h.shot("1664-ghost-text");
  const turnsAtGhost = turns();
  await input.press("Tab");
  await h.waitText((text) => text === "Run the tests again", "ghost accepted");
  assert.equal(turns(), turnsAtGhost, "Tab inserted the suggestion without sending");
  assert.equal(await ghost.count(), 0);
  await h.shot("1664-ghost-accepted");
  check("1664 ghost text shown after a turn; Tab inserts it unsent", { suggestionRequests: suggestionRequests() });
  await input.press("Control+c");

  // Typing dismisses the ghost text with no request; emptying the composer again does not bring it back.
  const beforeSecond = suggestionRequests();
  await h.send("second turn please", "Fixture reply.");
  await ghost.waitFor({ timeout: 45_000 });
  const afterSecond = suggestionRequests();
  await input.click();
  await input.pressSequentially("x");
  await ghost.waitFor({ state: "detached", timeout: 5_000 });
  await page.waitForTimeout(2_500);
  const afterTyping = suggestionRequests();
  await input.press("Control+c");
  await h.waitText((text) => text === "", "typed x cleared");
  await page.waitForTimeout(3_000);
  const typingDismiss = { beforeSecond, afterSecond, afterTyping, afterClear: suggestionRequests(), ghostAfterClear: await ghost.count() };
  report.typingDismiss = typingDismiss;
  await h.shot("1664-typing-dismissed");
  assert.equal(afterSecond, beforeSecond + 1, "one request for the second turn");
  assert.equal(afterTyping, afterSecond, "typing made no request");
  assert.equal(typingDismiss.afterClear, afterSecond, "clearing after typing made no request");
  assert.equal(typingDismiss.ghostAfterClear, 0, "the dismissed suggestion did not come back");
  check("1664 typing dismisses the ghost text with no request; it does not come back when the composer empties", typingDismiss);

  // No request while the composer has text when a turn ends.
  let release;
  holdGate = { promise: new Promise((resolve) => (release = resolve)) };
  await input.click();
  await input.fill("HOLD-REPLY please wait");
  await page.getByTestId("v4-composer-send").click();
  await page.getByTestId("v4-stop").waitFor({ timeout: 30_000 });
  await input.click();
  await input.pressSequentially("typing while it runs");
  const beforeHeld = suggestionRequests();
  release();
  await h.timeline().getByText("Held reply.").first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(4_000);
  const whileTyping = { beforeHeld, afterHeldTurn: suggestionRequests(), ghostShown: await ghost.count(), draft: await h.composerText() };
  await h.shot("1664-no-request-while-typing");
  assert.equal(whileTyping.afterHeldTurn, beforeHeld, "no request while the composer has text");
  assert.equal(whileTyping.ghostShown, 0);
  assert.equal(whileTyping.draft, "typing while it runs", "the draft was not touched");
  await input.press("Control+c");
  // Typing before the first eligible request does not consume admission: the empty composer asks once.
  await ghost.waitFor({ timeout: 45_000 }).catch(() => undefined);
  whileTyping.afterEmptied = suggestionRequests();
  whileTyping.ghostAfterEmptied = await ghost.count();
  holdGate = null;
  report.whileTyping = whileTyping;
  assert.equal(whileTyping.afterEmptied, beforeHeld + 1, "one request once the composer emptied");
  check("1664 no suggestion request while the composer has text; one request once it is emptied", whileTyping);

  // Settings → Agent behavior turns the next-prompt suggestion off: no request, nothing shown.
  await h.openSettings(["Agent behavior"]);
  const nextSwitch = page.getByTestId("settings-prompt-suggestions-next");
  await nextSwitch.waitFor({ timeout: 15_000 });
  await nextSwitch.click();
  await waitUntil(page, async () => (await h.readSettings()).promptSuggestions?.nextPrompt === false);
  assert.equal((await h.readSettings()).promptSuggestions?.nextPrompt, false, "saved off");
  await h.shot("1664-toggle-off");
  await h.backToWorkspace();
  const beforeOff = suggestionRequests();
  await h.send("after the toggle is off", "Fixture reply.");
  await page.waitForTimeout(5_000);
  const toggleOff = { beforeOff, after: suggestionRequests(), ghost: await ghost.count(), chip: await page.getByTestId("next-prompt-suggestion").count() };
  report.toggleOff = toggleOff;
  assert.equal(toggleOff.after, beforeOff, "no request with the setting off");
  assert.equal(toggleOff.ghost, 0);
  check("1664 with the next-prompt suggestion off no request is made and nothing is shown", toggleOff);

  // ---- Row 1652: plan ready for review, announced in the real app (plan mode, scripted ExitPlanMode).
  await page.getByTestId("chat-mode-select-trigger").click();
  await page.getByTestId("chat-mode-select-item-plan").click();
  await page.waitForTimeout(500);
  await input.click();
  await input.fill("PLAN-SOURCE make a plan");
  await page.getByTestId("v4-composer-send").click();
  const planAnnounced = await page
    .waitForFunction(() => window.__orvletLiveLog.some((entry) => entry.text.includes("Plan ready for review in")), undefined, { timeout: 30_000 })
    .then(() => true, () => false);
  await h.shot("1652-plan-ready");
  report.planAnnounced = planAnnounced;
  if (!planAnnounced) throw new Error(`plan-ready not announced; live log ${JSON.stringify(await liveLog())}; tool offered ${report.planToolOffered}`);
  // Approve the plan (this leaves plan mode); the run then finishes.
  await page.getByText("Exit plan mode and start implementation.").first().click();
  // Choosing the only option may answer at once; otherwise Submit does.
  await page.waitForTimeout(1_000);
  await page.getByRole("button", { name: "Submit", exact: true }).click({ timeout: 3_000 }).catch(() => undefined);
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 30_000 });
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
  await page.waitForTimeout(1_000);
  report.modeAfterPlan = await page.getByTestId("chat-mode-select-trigger").getAttribute("aria-label");
  check("1652 plan mode: the plan approval is announced as plan ready for review", { planToolOffered: report.planToolOffered });

  // ---- Row 1649: Ctrl+C keeps text and an image; ArrowUp restores both; sending empties the slot.
  await input.click();
  await input.fill("draft to clear and restore ");
  await app.evaluate(({ clipboard, nativeImage }, png) => clipboard.writeImage(nativeImage.createFromBuffer(Buffer.from(png, "base64"))), PNG.toString("base64"));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.paste());
  const chip = page.locator("[data-testid='v4-composer-root'], form, body").getByText(/image|\.png/iu).first();
  await chip.waitFor({ timeout: 10_000 }).catch(() => undefined);
  const attachmentCount = async () => page.evaluate(() => document.querySelectorAll("img[src^='blob:'], [data-attachment-id], [data-composer-attachment]").length);
  const withImage = await attachmentCount();
  await h.shot("1649-draft-with-image");
  await input.press("Control+c");
  await h.waitText((text) => text === "", "cleared");
  const afterClear = await attachmentCount();
  await h.shot("1649-cleared");
  await input.press("ArrowUp");
  await h.waitText((text) => text.includes("draft to clear and restore"), "restored");
  const afterRestore = await attachmentCount();
  await h.shot("1649-restored");
  assert.ok(withImage >= 1, `an image attachment chip was shown (${withImage})`);
  assert.ok(afterClear < withImage, `clearing removed the image (${afterClear} of ${withImage})`);
  assert.ok(afterRestore >= withImage, `the image came back (${afterRestore} of ${withImage})`);
  check("1649 Ctrl+C clears text and image; ArrowUp restores both", { withImage, afterClear, afterRestore });
  // Edit ▸ Restore Cleared Draft through the real application menu.
  await input.press("Control+c");
  await h.waitText((text) => text === "", "cleared again");
  await app.evaluate(({ Menu }) => {
    const edit = Menu.getApplicationMenu().items.find((item) => item.label === "Edit");
    edit.submenu.items.find((item) => item.label === "Restore Cleared Draft").click();
  });
  await h.waitText((text) => text.includes("draft to clear and restore"), "menu restore");
  check("1649 Edit > Restore Cleared Draft restores into the focused composer");
  const turnsBefore = turns();
  await page.getByTestId("v4-composer-send").click();
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
  // The fixture model is not a vision model, so the turn ends with Orvlet's notice instead of a request.
  await h.timeline().getByText("draft to clear and restore").first().waitFor({ timeout: 30_000 });
  report.imageTurnModelRequests = turns() - turnsBefore;
  await input.click();
  await input.press("ArrowUp");
  const recalled = await h.waitText((text) => text.length > 0, "history after send");
  assert.match(recalled, /draft to clear and restore/u, "Up now recalls prompt history (the slot was emptied by the send)");
  await input.press("Control+c");
  check("1649 the restored draft was sent once and the slot was empty afterwards");

  // ---- Row 1671: Ctrl+R searches prompt history; Enter inserts unsent.
  await h.send("unique alpha prompt for search", "Fixture reply.");
  await input.click();
  await input.press("Control+r");
  const search = page.getByLabel("Search prompt history");
  await search.waitFor();
  await search.fill("alpha");
  await page.getByRole("option", { name: /unique alpha prompt for search/u }).waitFor();
  await h.shot("1671-history-search");
  const turnsAtSearch = turns();
  await search.press("Enter");
  await h.waitText((text) => text === "unique alpha prompt for search", "search inserted");
  assert.equal(turns(), turnsAtSearch, "Enter in the search box does not send");
  await input.press("Control+r");
  await page.getByLabel("Search prompt history").press("Escape");
  assert.equal(await h.composerText(), "unique alpha prompt for search", "Escape leaves the draft");
  check("1671 Ctrl+R finds an earlier prompt, Enter inserts it unsent, Escape cancels");
  await input.press("Control+c");

  // ---- Row 1684: rich paste keeps links; plain paste and Paste and Match Style keep only text.
  await app.evaluate(({ clipboard }) =>
    clipboard.write({ html: '<p>Read <a href="https://example.com/guide">the guide</a> now.</p>', text: "Read the guide now." }),
  );
  await input.click();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.paste());
  await h.waitText((text) => text.includes("[the guide](https://example.com/guide)"), "rich paste");
  await input.press("Control+c");
  await input.press("Meta+Shift+v");
  await h.waitText((text) => text === "Read the guide now.", "plain paste key");
  await input.press("Control+c");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.pasteAndMatchStyle());
  await h.waitText((text) => text === "Read the guide now.", "paste and match style");
  await h.shot("1684-plain-paste");
  check("1684 rich paste makes a Markdown link; Shift+Cmd+V and Paste and Match Style paste plain text");
  await input.press("Control+c");

  // ---- Row 1680: quote a formatted reply with ⌘L (Markdown kept), Add as context and ⌘I.
  await h.send("QUOTE-SOURCE please answer", "It came from the fixture.");
  const turnsAtQuote = turns();
  await showSelectionMenu(page, "forty-two", { wholeParagraph: true });
  await h.shot("1680-selection-menu");
  await page.keyboard.press("Meta+l");
  const quoted = await h.waitText((text) => text.includes("> The"), "quote inserted by Cmd+L");
  report.quotedMarkdown = quoted;
  assert.match(quoted, /> The \*\*answer\*\* is `forty-two`, see \[the docs\]\(https:\/\/example\.com\/docs\)\. It came from the fixture\./u, "Markdown kept");
  assert.match(quoted, /\[Quoted reply\]\(task:\/\/[A-Za-z0-9_-]+#row-\d+\)/u);
  assert.equal(turns(), turnsAtQuote, "quoting sends nothing");
  await h.shot("1680-quote-in-composer");
  check("1680 Cmd+L quotes the selection with its Markdown (bold, code, link) and a back-link; nothing sent", { quoted });
  await page.getByTestId("v4-composer-send").click();
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
  const backLink = page.locator("[data-quoted-reply-row]").first();
  await backLink.waitFor({ timeout: 15_000 });
  await backLink.click();
  await page.locator("[data-quote-highlight='true']").first().waitFor({ timeout: 5_000 });
  await h.shot("1680-back-link-highlight");
  check("1680 the sent quote's back-link scrolls to and outlines the source row");
  // Add as context: the button, then ⌘I; chips, the draft unchanged, nothing sent.
  const turnsAtContext = turns();
  const selectionChips = page.locator("[data-conversation-selection-reference-count]");
  await input.click();
  await input.fill("context draft");
  await showSelectionMenu(page, "forty-two", { wholeParagraph: false });
  await page.locator("[data-conversation-selection-action='add-to-task']").click();
  await selectionChips.first().waitFor({ timeout: 10_000 });
  const firstCount = await selectionChips.first().getAttribute("data-conversation-selection-reference-count");
  await showSelectionMenu(page, "It came from the fixture.", { wholeParagraph: false });
  await page.keyboard.press("Meta+i");
  await waitUntil(page, async () => (await selectionChips.first().getAttribute("data-conversation-selection-reference-count")) !== firstCount);
  const secondCount = await selectionChips.first().getAttribute("data-conversation-selection-reference-count");
  await h.shot("1680-add-as-context");
  const contextDraft = await h.composerText();
  report.addAsContext = { firstCount, secondCount, draft: contextDraft, modelRequests: turns() - turnsAtContext };
  assert.equal(firstCount, "1");
  assert.equal(secondCount, "2", "Cmd+I added the second selection");
  assert.equal(contextDraft, "context draft", "the draft text is unchanged");
  assert.equal(turns(), turnsAtContext, "nothing sent");
  check("1680 Add to current task and Cmd+I attach selections as context chips; draft unchanged, nothing sent", report.addAsContext);
  // Remove the chips so later turns carry no selections.
  for (let index = 0; index < 4 && (await selectionChips.count()) > 0; index += 1) {
    await selectionChips.first().getByRole("button").last().click().catch(() => undefined);
    await page.waitForTimeout(300);
  }
  report.addAsContext.chipsLeft = await selectionChips.count();
  await input.click();
  await input.press("Control+c");

  // ---- Row 1651: two skills from the slash menu, each loaded by its own Skill call; meter; removal.
  await page.waitForTimeout(1_000);
  await input.click();
  const addSkill = async (name) => {
    const before = await h.composerText();
    await input.pressSequentially(`/${name}`);
    // The skill catalog loads with the slash panel; wait until the panel offers the skill.
    await page.getByText(new RegExp(`Fixture skill ${name}\\.`, "u")).first().waitFor({ timeout: 20_000 });
    await input.press("Enter");
    await h.waitText((text) => !text.includes(`/${name}`) && text !== before, `skill ${name} chip`);
  };
  const meter = page.getByTestId("chat-context-usage-trigger");
  const meterLabel = async () => ((await meter.count()) > 0 ? await meter.first().getAttribute("aria-label") : null);
  const meterBefore = await meterLabel();
  for (const name of ["fxalpha", "fxbravo"]) await addSkill(name);
  await input.pressSequentially("fix the bug");
  await h.shot("1651-two-skills");
  const twoSkillTurn = turns();
  await page.getByTestId("v4-composer-send").click();
  await h.timeline().getByText("Skills loaded: fxalpha, fxbravo.").first().waitFor({ timeout: 45_000 });
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
  const skillRequests = model.requests.filter((request) => request.offersTools).slice(twoSkillTurn).map((request) => request.text);
  await waitUntil(page, async () => (await meterLabel()) !== meterBefore, 5_000);
  const meterAfter = await meterLabel();
  report.skillMeter = {
    requests: skillRequests.length,
    secondHasAlphaOnly: (skillRequests[1] ?? "").includes("Fixture instructions for fxalpha") && !(skillRequests[1] ?? "").includes("Fixture instructions for fxbravo"),
    lastHasBoth: (skillRequests.at(-1) ?? "").includes("Fixture instructions for fxalpha") && (skillRequests.at(-1) ?? "").includes("Fixture instructions for fxbravo"),
    meterBefore,
    meterAfter,
    lastRequestChars: (skillRequests.at(-1) ?? "").length,
  };
  await h.shot("1651-meter-after-skills");
  assert.match(skillRequests[0] ?? "", /\$fxalpha[\s\S]*\$fxbravo/u, "the message carries both skills in order");
  assert.equal(skillRequests.length, 3, "one request per skill load, then the answer");
  assert.ok(report.skillMeter.secondHasAlphaOnly, "fxalpha loaded first");
  assert.ok(report.skillMeter.lastHasBoth, "both skills' instructions are in the turn's last request");
  assert.ok(meterAfter, "the context meter is shown");
  assert.notEqual(meterAfter, meterBefore, "the meter moved");
  check("1651 two skills chosen from the slash menu load in order (one Skill call each) and the meter counts the loaded instructions", report.skillMeter);
  // Removing a chip before sending removes that skill.
  await input.click();
  await addSkill("fxcharlie");
  await addSkill("fxdelta");
  for (let index = 0; index < 4 && (await h.composerText()).includes("fxdelta"); index += 1) await input.press("Backspace");
  const afterRemove = await h.composerText();
  assert.ok(afterRemove.includes("fxcharlie") && !afterRemove.includes("fxdelta"), `Backspace removed the last chip: ${afterRemove}`);
  await input.press("End");
  await input.pressSequentially(" removal check");
  const removalTurn = turns();
  await page.getByTestId("v4-composer-send").click();
  await h.timeline().getByText("Skills loaded: fxcharlie.").first().waitFor({ timeout: 45_000 });
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
  const removalRequest = model.requests.filter((request) => request.offersTools).slice(removalTurn)[0]?.text ?? "";
  assert.ok(removalRequest.includes("$fxcharlie") && !removalRequest.includes("$fxdelta"), "the removed skill was not sent");
  check("1651 Backspace removes a skill chip and the sent message no longer names that skill", { draft: afterRemove });
  // Six chips are accepted; the seventh is refused.
  await input.click();
  for (const name of SKILLS) await addSkill(name);
  await input.pressSequentially("/fxgolf");
  await page.getByText(/Fixture skill fxgolf\./u).first().waitFor({ timeout: 20_000 });
  await input.press("Enter");
  const toastShown = await page.getByText("At most six skills can be used in one message.").first().waitFor({ timeout: 5_000 }).then(() => true, () => false);
  await h.shot("1651-seventh-refused");
  const refusedDraft = await h.composerText();
  report.seventhSkill = { draft: refusedDraft, toastShown };
  assert.ok(toastShown, "the refusal message is shown");
  for (const name of SKILLS) assert.ok(refusedDraft.includes(name), `${name} chip kept`);
  assert.ok(!refusedDraft.includes("fxgolf"), "the seventh skill was not added");
  check("1651 a seventh skill chip is refused with a message; the draft keeps six chips", report.seventhSkill);
  await input.press("Control+c");

  // ---- Row 1663: the leader key in Settings → Shortcuts, the overlay, conflicts.
  await h.openSettings(["Keyboard Shortcuts", "Shortcuts"]);
  await page.getByTestId("settings-leader-key").waitFor({ timeout: 15_000 });
  await page.getByTestId("settings-leader-key-record").click();
  await page.keyboard.press("Meta+b");
  const conflictError = await page.getByTestId("settings-leader-key-error").innerText();
  assert.match(conflictError, /⌘ ?B is already bound to Toggle Sidebar\./u);
  assert.equal((await h.readSettings()).shortcutLeader, undefined, "nothing saved on a conflict");
  await h.shot("1663-leader-conflict");
  // A composer-scoped key counts too (Ctrl+G opens the draft in the external editor).
  await page.getByTestId("settings-leader-key-record").click();
  await page.keyboard.press("Control+g");
  const composerConflict = await page.getByTestId("settings-leader-key-error").innerText();
  assert.match(composerConflict, /G is already bound to Edit Draft in External Editor\./u);
  assert.equal((await h.readSettings()).shortcutLeader, undefined, "nothing saved on a composer-key conflict");
  report.leaderConflicts = { conflictError, composerConflict };
  await page.getByTestId("settings-leader-key-record").click();
  await page.keyboard.press("Control+q");
  await waitUntil(page, async () => Boolean((await h.readSettings()).shortcutLeader?.key));
  assert.equal((await h.readSettings()).shortcutLeader?.key, "Ctrl+q");
  const leaderLabel = await page.getByTestId("settings-leader-key-value").innerText();
  await page.getByTestId("settings-leader-key-char").fill("s");
  await page.getByTestId("settings-leader-key-add").click();
  assert.match(await page.getByTestId("settings-leader-key-error").innerText(), /S is already bound to Open Settings\./u);
  await page.getByTestId("settings-leader-key-char").fill("x");
  await page.getByTestId("settings-leader-key-command").selectOption("toggleSidebar");
  await page.getByTestId("settings-leader-key-add").click();
  await waitUntil(page, async () => Boolean((await h.readSettings()).shortcutLeader?.bindings?.x));
  const leaderSaved = (await h.readSettings()).shortcutLeader;
  assert.equal(leaderSaved?.bindings?.x, "toggleSidebar");
  await h.shot("1663-leader-settings");
  check("1663 Settings > Shortcuts: a conflicting leader key is refused with the reason and not saved; Ctrl+Q is saved; a taken second key is refused; X is added", { leaderSaved, leaderLabel, conflictError });
  await h.backToWorkspace();
  const overlay = page.getByTestId("leader-key-overlay");
  await input.click();
  await page.keyboard.press("Control+q");
  await overlay.waitFor({ timeout: 5_000 });
  const overlayText = await overlay.innerText();
  assert.match(overlayText, /Toggle Sidebar/u);
  await page.keyboard.press("z");
  assert.equal(await page.getByTestId("leader-key-notice").innerText(), "No command on Z.");
  assert.equal(await overlay.isVisible(), true, "an unbound key keeps the list open");
  assert.equal(await h.composerText(), "", "keys pressed while the list is open do not reach the composer");
  await h.shot("1663-leader-overlay");
  await page.keyboard.press("Escape");
  await overlay.waitFor({ state: "detached", timeout: 5_000 });
  const sidebar = page.getByTestId("sidebar");
  // A collapsed sidebar stays in the page; it is shown while its box has width on screen.
  const sidebarShown = async () => {
    const box = await sidebar.first().boundingBox().catch(() => null);
    return Boolean(box && box.width > 40 && box.x + box.width > 40);
  };
  const sidebarBefore = await sidebarShown();
  await page.keyboard.press("Control+q");
  await overlay.waitFor({ timeout: 5_000 });
  await page.keyboard.press("x");
  await overlay.waitFor({ state: "detached", timeout: 5_000 });
  await page.waitForTimeout(800);
  const sidebarAfter = await sidebarShown();
  await h.shot("1663-leader-ran-command");
  assert.notEqual(sidebarAfter, sidebarBefore, "Leader then X toggled the sidebar");
  await page.keyboard.press("Control+q");
  await overlay.waitFor({ timeout: 5_000 });
  await page.keyboard.press("x");
  await overlay.waitFor({ state: "detached", timeout: 5_000 });
  await page.waitForTimeout(800);
  check("1663 the leader overlay lists bindings, stays open on an unbound key, closes on Escape and runs a bound command", { overlayText, sidebarBefore, sidebarAfter });

  // ---- Row 1649: a task's cleared draft is discarded when the task closes (its tab leaves the strip).
  await input.click();
  await input.fill("draft for the closed task");
  await input.press("Control+c");
  await h.waitText((text) => text === "", "draft cleared before close");
  await page.getByTestId("conversation-new-task").filter({ visible: true }).first().click();
  await h.send("second task hello", "Second task reply.");
  const strip = page.getByTestId("open-task-tab-strip");
  await strip.waitFor({ timeout: 15_000 });
  // Switching tasks keeps the slot: back on the first task, Up restores it; clear it again.
  await strip.getByRole("tab", { name: /Fixture title/u }).click();
  await h.timeline().getByText("unique alpha prompt for search").first().waitFor({ timeout: 15_000 });
  await input.click();
  await input.press("ArrowUp");
  await h.waitText((text) => text === "draft for the closed task", "slot kept across a task switch");
  await input.press("Control+c");
  // The second task's tab (its tab may still read "New task": the task has no project).
  report.tabTitles = await strip.getByRole("tab").allInnerTexts();
  await strip.getByRole("tab").filter({ hasNotText: "Fixture title" }).first().click();
  await h.timeline().getByText("Second task reply.").first().waitFor({ timeout: 15_000 });
  await strip.getByRole("button", { name: "Close the tab of Fixture title" }).click();
  await h.shot("1649-task-tab-closed");
  await page.getByTestId("sidebar").getByText("Fixture title", { exact: true }).first().click();
  await h.timeline().getByText("unique alpha prompt for search").first().waitFor({ timeout: 15_000 });
  await input.click();
  await input.press("ArrowUp");
  await page.waitForTimeout(500);
  const afterTaskClose = await h.composerText();
  report.taskClose = { afterTaskClose };
  await h.shot("1649-after-task-close");
  assert.notEqual(afterTaskClose, "draft for the closed task", "the closed task's cleared draft was discarded");
  await input.press("Control+c");
  check("1649 a task's cleared draft survives switching tasks and is discarded when its tab is closed", report.taskClose);

  // ---- Row 1652: the live regions announced working, finished and plan ready.
  const log = await liveLog();
  report.liveRegions = log;
  assert.ok(log.some((line) => /^polite: .*Fixture title is working/u.test(line)), "working announced");
  assert.ok(log.some((line) => /^polite: .*Fixture title finished/u.test(line)), "finished announced");
  assert.ok(log.some((line) => /^assertive: .*Plan ready for review in Fixture title/u.test(line)), "plan ready announced");
  check('1652 the live regions announced "Fixture title is working", "Fixture title finished" and "Plan ready for review in Fixture title" (VoiceOver pass is owner-gated)', { entries: log.length });
  assert.deepEqual(desktop.pageErrors, []);
  await restoreClipboard();
  await desktop.close();
  desktop = null;

  // ---- Restart on the same profile.
  desktop = await launch("composer-v508-restart");
  ({ page, app } = desktop);
  h = pageHelpers(page, { output, report, home: desktop.home });
  const input2 = h.input;
  // Row 1671: an earlier session's prompt is found after the restart.
  await input2.click();
  await input2.press("Control+r");
  const search2 = page.getByLabel("Search prompt history");
  await search2.waitFor();
  await search2.fill("alpha");
  await page.getByRole("option", { name: /unique alpha prompt for search/u }).waitFor({ timeout: 10_000 });
  await h.shot("1671-after-restart");
  await search2.press("Escape");
  check("1671 after a restart Ctrl+R finds a prompt sent in the earlier session");
  // Row 1663: the leader key survived the restart.
  const overlay2 = page.getByTestId("leader-key-overlay");
  await page.keyboard.press("Control+q");
  await overlay2.waitFor({ timeout: 5_000 });
  assert.match(await overlay2.innerText(), /Toggle Sidebar/u);
  await h.shot("1663-leader-after-restart");
  await page.keyboard.press("Escape");
  await overlay2.waitFor({ state: "detached", timeout: 5_000 });
  check("1663 the leader key and its added binding are read again after a restart");
  // Row 1671: Save prompt history off — earlier prompts are no longer offered; this run's are.
  await h.openSettings(["Data & storage"]);
  const historySwitch = page.getByTestId("settings-prompt-history-switch");
  await historySwitch.waitFor({ timeout: 15_000 });
  await historySwitch.click();
  await waitUntil(page, async () => (await h.readSettings()).historyPersistence === "none");
  assert.equal((await h.readSettings()).historyPersistence, "none");
  await h.shot("1671-history-off");
  await h.backToWorkspace();
  await h.send("beta prompt of this run", "Fixture reply.");
  await input2.click();
  await input2.press("Control+r");
  const search3 = page.getByLabel("Search prompt history");
  await search3.waitFor();
  await search3.fill("alpha");
  await page.waitForTimeout(1_500);
  const alphaOffered = await page.getByRole("option", { name: /unique alpha prompt for search/u }).count();
  await h.shot("1671-history-off-alpha");
  await search3.fill("beta");
  await page.getByRole("option", { name: /beta prompt of this run/u }).waitFor({ timeout: 10_000 });
  await h.shot("1671-history-off-beta");
  await search3.press("Escape");
  report.historyOff = { alphaOffered };
  assert.equal(alphaOffered, 0, "with Save prompt history off, an earlier session's prompt is not offered");
  check("1671 with Save prompt history off only this run's prompts are searchable", report.historyOff);
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  if (desktop) report.liveRegionsAtFailure = await desktop.page.evaluate(() => window.__orvletLiveLog ?? null).catch(() => null);
} finally {
  await restoreClipboard().catch(() => {});
  if (desktop) await desktop.close();
  model.close();
  report.modelRequests = model.requests.map((request) => ({ offersTools: request.offersTools, chars: request.text.length }));
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ checks: report.checks.length, errors: report.errors }, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
