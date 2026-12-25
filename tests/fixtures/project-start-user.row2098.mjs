// Test-user interaction with the shared native/ACP question card.
export async function answerProjectQuestion(page, report, save, correction, choice) {
  const card = page.locator('[data-elicitation-dialog-card="true"]');
  report.questions ??= [];
  report.questions.push(await card.innerText());
  await save();
  const currentCard = await card.elementHandle();
  const settled = async () => {
    await page.waitForFunction(element => !element.isConnected, currentCard, { timeout: 15_000 });
    return "sent";
  };
  try {
    const submit = card.getByRole("button", { name: "Submit", exact: true });
    const finalPage = await submit.count() > 0;
    if (correction) {
      const input = card.locator("textarea");
      if (!await input.count()) throw new Error("This question surface has no free-text correction input");
      // A real pointer action releases the inline prompt's automatic-focus guard.
      await input.click();
      await input.fill(correction);
      report.correctionInput = { valueAfterFill: await input.inputValue() };
      await input.blur();
      report.correctionInput.valueAfterBlur = await input.inputValue();
      await save();
      if (report.correctionInput.valueAfterBlur !== correction) {
        throw new Error("The correction field lost its value before submission");
      }
    } else {
      const option = choice ? card.getByRole("option").filter({ has: page.getByText(choice, { exact: true }) }).first() : card.getByRole("option").first();
      if (choice && !await option.count()) throw new Error(`Required explicit choice is missing: ${choice}`);
      if (choice === "Research alternatives" || choice === "Skip research") { report.selectedResearchChoice = choice; await save(); }
      const checkbox = card.getByRole("checkbox").first();
      if (await option.count()) {
        await option.click();
        // Single-choice cards advance themselves; clicking Continue again would skip a page.
        return finalPage ? await settled() : "advanced";
      } else if (await checkbox.count()) await checkbox.click();
      else throw new Error("Interview has no offered answer; explicit test-user input is required");
    }
    // Native single-choice cards can submit on selection.
    if (!await card.isVisible()) return await settled();
    const action = finalPage ? submit : card.getByRole("button", { name: "Continue", exact: true });
    try {
      await action.click({ timeout: 2_000 });
    } catch (error) {
      if (!await card.isVisible()) return await settled();
      throw error;
    }
    return finalPage ? await settled() : "advanced";
  } finally {
    await currentCard?.dispose();
  }
}

// The fixture user's one-shot approval stays on the normal permission surface.
export async function approveProjectTool(page, report, save, denyResearch = false) {
  const panel = page.getByTestId("permission-panel");
  const allow = panel.locator('[data-permission-option-kind="allowOnce"]');
  if (!await allow.count()) return false;
  let text;
  try { text = await panel.innerText({ timeout: 1_000 }); } catch { return false; }
  const network = /Web\s*(?:Search|Fetch)|Allow Orvlet to (?:fetch a web page|search the web)\?/iu.test(text);
  if (network && report.selectedResearchChoice !== "Research alternatives") {
    throw new Error("Network research permission appeared before explicit research consent");
  }
  try {
    const choice = network && denyResearch ? "rejectOnce" : "allowOnce";
    await panel.locator(`[data-permission-option-kind="${choice}"]`).first().click({ timeout: 4_000 });
    report.permissions ??= [];
    report.permissions.push({ choice, text });
    await save();
  } catch {
    // A re-render can remove the panel before the pointer action; retry the current surface.
  }
  return true;
}

// Explicit fixture-user preferences, not workflow decisions or permission grants.
export function projectResearchChoice(question, research, denied) {
  if (question.startsWith("Resume")) return "Resume interview";
  if (question.startsWith("Research")) return denied ? "Continue without research" : "Keep researching";
  if (question.startsWith("Alternatives")) return research ? "Research alternatives" : "Skip research";
  return undefined;
}
