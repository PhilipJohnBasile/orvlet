// Page helpers for tests/composer-v508-real-app.electron.mjs: composer text, sending, Settings
// navigation, reply selection and the scripted model's view of the last user message.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** The text of the last user message of a chat request (string or content parts), meta context skipped. */
export function lastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    const content = message.content;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text ?? "").join("") : "";
    if (/^<system-reminder>|^The following skills are available/u.test(text.trim())) continue;
    return text;
  }
  return "";
}

export const waitUntil = async (page, predicate, timeout = 10_000) => {
  for (let waited = 0; waited < timeout; waited += 200) {
    if (await predicate()) return true;
    await page.waitForTimeout(200);
  }
  return predicate();
};

/** Page helpers bound to the current launch. */
export function helpers(page, { output, report, home }) {
  const input = page.getByTestId("v4-composer-input");
  const shot = async (name) => {
    const path = join(output, `${String(report.screenshots.length + 1).padStart(2, "0")}-${name}.png`);
    await page.screenshot({ path });
    report.screenshots.push(path);
  };
  const composerText = () => input.innerText().then((value) => value.replace(/ /gu, " ").trim());
  const waitText = async (predicate, label, timeout = 15_000) => {
    const deadline = Date.now() + timeout;
    let last = "";
    while (Date.now() < deadline) {
      last = await composerText();
      if (predicate(last)) return last;
      await page.waitForTimeout(100);
    }
    throw new Error(`${label}: composer text was ${JSON.stringify(last)}`);
  };
  const timeline = () => page.getByTestId("v4-timeline");
  const send = async (text, answer) => {
    await input.click();
    await input.fill(text);
    await page.getByTestId("v4-composer-send").click();
    await timeline().getByText(answer).first().waitFor({ timeout: 30_000 });
    await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
  };
  const openSettings = async (names) => {
    if ((await page.getByText("Back to workspace", { exact: true }).count()) === 0) {
      await page.getByTestId("task-settings-button").click();
      await page.getByText("Back to workspace", { exact: true }).waitFor({ timeout: 15_000 });
    }
    for (const name of names) {
      const button = page.getByRole("button", { name, exact: true }).first();
      if (await button.isVisible().catch(() => false)) {
        await button.click();
        return;
      }
    }
    const navNames = await page.getByRole("button").allInnerTexts();
    throw new Error(`settings section ${names.join("/")} not found; buttons: ${navNames.slice(0, 80).join(" | ")}`);
  };
  const backToWorkspace = async () => {
    await page.getByText("Back to workspace", { exact: true }).click();
    await input.waitFor({ timeout: 15_000 });
  };
  const readSettings = async () => JSON.parse(await readFile(join(home, ".orvlet/v2/setting.json"), "utf8"));
  return { input, shot, composerText, waitText, timeline, send, openSettings, backToWorkspace, readSettings };
}

/** Selects the last rendered reply paragraph containing `needle`, or just `needle`. */
export async function selectInReply(page, needle, { wholeParagraph }) {
  await page.evaluate(
    ({ needle, wholeParagraph }) => {
      const root = document.querySelector("[data-testid='v4-timeline']");
      const range = document.createRange();
      if (wholeParagraph) {
        const paragraph = Array.from(root.querySelectorAll("p")).reverse().find((node) => node.textContent.includes(needle));
        if (!paragraph) throw new Error(`paragraph with ${needle} not found`);
        range.selectNodeContents(paragraph);
      } else {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let node;
        let found = null;
        while ((node = walker.nextNode())) if (node.textContent.includes(needle)) found = node;
        if (!found) throw new Error(`text ${needle} not found`);
        const at = found.textContent.indexOf(needle);
        range.setStart(found, at);
        range.setEnd(found, at + needle.length);
      }
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      const target = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
      target?.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      document.dispatchEvent(new Event("selectionchange"));
    },
    { needle, wholeParagraph },
  );
}

/** Selects and waits for the selection menu; the row can re-render, so it selects again if needed. */
export async function showSelectionMenu(page, needle, options) {
  const menu = page.locator("[data-conversation-selection-action='add-to-task']");
  for (let attempt = 0; attempt < 6 && !(await menu.isVisible()); attempt += 1) {
    await page.waitForTimeout(500);
    await selectInReply(page, needle, options);
    await menu.waitFor({ timeout: 2_500 }).catch(() => undefined);
  }
  await menu.waitFor({ timeout: 10_000 });
}
