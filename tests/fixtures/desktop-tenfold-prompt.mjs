// Exercise all three entry points in a disposable profile. Only the final explicit Send
// may call the scripted local provider.
import { TENFOLD_PROMPT } from "../../packages/shared/src/prompt-presets.ts";
import { runPinnedDesktop } from "./run-pinned-desktop.mjs";
import { assert, join, readFile, textOf, waitFor } from "./trd-real-app-common.mjs";

const slots = Array.from({ length: 10 }, (_, i) => "Personal prompt " + (i + 1));
const prefix = "Focus on startup.";
await runPinnedDesktop({
  name: "tenfold-prompt",
  scope: "Disposable profile with all ten personal presets filled and a scripted local provider",
  settings: { promptPresets: slots, confirmQuitWhileRunning: false },
  script: [{ text: ["Investigation requested."] }],
  modelOptions: { skipMemoryExtraction: true },
  async run({ page, model, fixture, check, shot }) {
    const composer = page.getByTestId("v4-composer-input").filter({ visible: true }).first();
    const send = page.getByTestId("v4-composer-send").filter({ visible: true }).first();
    async function submitLocal(command) {
      await composer.fill(command);
      await composer.press("Escape");
      await send.click();
    }
    async function expectDraft(expected = TENFOLD_PROMPT.text) {
      await waitFor(async () => (await composer.innerText()).replace(/\r\n/gu, "\n").trim() === expected,
        "the exact editable question with paragraph breaks", 12_000);
      assert.equal(model.turnRequests.length, 0);
      assert.ok(await composer.isEditable());
    }
    await submitLocal("/presets");
    const panel = page.locator("[data-prompt-presets]").filter({ visible: true }).first();
    await panel.waitFor();
    assert.equal(await panel.locator("[data-preset-slot]").count(), 10);
    for (const [i, text] of slots.entries()) {
      assert.ok((await panel.locator('[data-preset-slot="' + (i + 1) + '"]').innerText()).includes(text));
    }
    const favorite = panel.getByRole("button", { name: TENFOLD_PROMPT.title, exact: true });
    await favorite.waitFor();
    await shot("favorites");
    await favorite.click();
    await panel.waitFor({ state: "hidden" });
    await expectDraft();
    const settings = JSON.parse(await readFile(join(fixture.home, ".orvlet/v2/setting.json"), "utf8"));
    assert.deepEqual(settings.promptPresets, slots);
    await check("The favorite inserts an editable draft and preserves all ten personal prompts");

    await submitLocal("/10x");
    await expectDraft();
    await check("Submitting /10x inserts the question locally with no model request");

    await submitLocal("/10x Check startup first.");
    await expectDraft(TENFOLD_PROMPT.text + "\nCheck startup first.");
    assert.ok(await composer.locator("br").count() > 0, "Instructions start on a real new line");
    await check("The shortcut preserves extra instructions below the favorite");

    await submitLocal("/presets");
    await panel.waitFor();
    await waitFor(() => panel.getByRole("listbox").evaluate((node) => node === document.activeElement),
      "focus on the personal slots");
    await page.keyboard.press("ArrowUp");
    await waitFor(() => favorite.evaluate((node) => node === document.activeElement), "favorite focus");
    await page.keyboard.press("Enter");
    await panel.waitFor({ state: "hidden" });
    await expectDraft();
    await check("Up from slot 1 and Enter insert the favorite without sending");

    const picker = page.getByTestId("prompt-suggestion-panel").filter({ visible: true }).first();
    await composer.fill(prefix + " /presets");
    await picker.getByRole("option").filter({ hasText: "Insert an Orvlet favorite" }).click();
    await panel.waitFor();
    await favorite.click();
    await panel.waitFor({ state: "hidden" });
    await expectDraft(prefix + "\n" + TENFOLD_PROMPT.text);
    await check("The dialog preserves the original draft and appends the complete favorite");

    await composer.fill(prefix + " /10x");
    const option = picker.getByRole("option").filter({ hasText: TENFOLD_PROMPT.title });
    await option.waitFor();
    await shot("tenfold-shortcut");
    await option.click();
    const expanded = prefix + " " + TENFOLD_PROMPT.text;
    await expectDraft(expanded);
    const breaks = await composer.locator("br").count();
    assert.ok(breaks >= 2, "The shortcut creates real line breaks in the editor");
    await shot("tenfold-draft");
    await check("The slash menu replaces its token and leaves the question unsent");

    await waitFor(() => composer.evaluate((node) => node === document.activeElement), "composer focus");
    await composer.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
    const suffix = " Check startup first.";
    await page.keyboard.insertText(suffix);
    await expectDraft(expanded + suffix);
    await send.click();
    await waitFor(async () => model.turnRequests.length >= 1, "one explicit send");
    const messages = model.turnRequests[0].messages;
    const user = messages.filter((m) => m.role === "user").map((m) => textOf(m.content)).join("\n");
    assert.ok(user.includes(expanded + suffix), "Sent text preserves the prefix, two paragraphs and edit");
    const system = messages.filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n");
    assert.ok(system.includes("When asked to find a 10× improvement"));
    assert.ok(!system.includes("my really cracked engineering friend"));
    await page.getByText("Investigation requested.", { exact: true }).first().waitFor();
    assert.equal(model.turnRequests.length, 1);
    await check("The explicit send carries the edited question and the full working-method verification rule");
  },
});
