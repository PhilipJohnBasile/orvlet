// Row 1609 v514 follow-up legs for tests/fixtures/ui-flicker-real-app.mjs (specs/editor-workspace.md):
// - state: after a turn with a tool call and enough history to scroll, the conversation's scroll offset,
//   the focused composer and an expanded/collapsed transcript disclosure (the tool call's) survive a
//   Chat -> Code -> Chat round trip. The switch buttons are clicked through the DOM (element.click()),
//   as a menu command or shortcut would, so the test pointer does not move focus itself.
// - move: moving a side-pane tab to another group from its context menu ("Move to another group" /
//   "Move to group N") paints no blank frame and keeps the side pane's panel element.
// Every transition goes through the caller's collectFrames, so the pixel/layout checks apply too.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

async function waitUntil(read, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export async function runStateLeg({ page, collectFrames, check, receipt, replyText }) {
  const composer = page.getByTestId("v4-composer-input").first();
  const send = async (text, count) => {
    await composer.click();
    await page.keyboard.insertText(text);
    await page.keyboard.press("Enter");
    await waitUntil(async () => (await page.getByText(replyText, { exact: false }).count()) >= count, `reply ${count}`);
  };
  let replies = await page.getByText(replyText, { exact: false }).count();
  await send("TOOL-STATE: list the project files", (replies += 1));
  // History until the conversation scrolls.
  const scrollFacts = () =>
    page.evaluate(() => {
      const timeline = document.querySelector('[data-testid="v4-timeline"]');
      let element = timeline;
      while (element && element !== document.body) {
        const overflowY = getComputedStyle(element).overflowY;
        if ((overflowY === "auto" || overflowY === "scroll") && element.scrollHeight > element.clientHeight + 40) break;
        element = element.parentElement;
      }
      if (!element || element === document.body) return null;
      window.__stateScrollEl = element;
      return { scrollHeight: element.scrollHeight, clientHeight: element.clientHeight };
    });
  for (let turn = 0; turn < 10 && !(await scrollFacts()); turn += 1) await send(`state scroll seed ${turn}`, (replies += 1));
  const facts = await scrollFacts();
  assert.ok(facts, "the conversation scrolls");

  // Toggle the first transcript disclosure (the tool call's group) and tag it.
  const disclosure = await page.evaluate(() => {
    const candidates = [...document.querySelectorAll('[data-testid="v4-timeline"] [aria-expanded]')];
    const element = candidates.find((candidate) => /Glob|tool|Listed|Searched|file/iu.test(candidate.textContent ?? "")) ?? candidates[0];
    if (!element) return null;
    const before = element.getAttribute("aria-expanded");
    element.click();
    window.__stateDisclosure = element;
    return { before, text: (element.textContent ?? "").replace(/\s+/gu, " ").trim().slice(0, 120) };
  });
  assert.ok(disclosure, "the transcript has a disclosure (the tool call)");
  await delay(400);
  disclosure.after = await page.evaluate(() => window.__stateDisclosure.getAttribute("aria-expanded"));
  assert.notEqual(disclosure.after, disclosure.before, "the disclosure toggled");

  // Scroll to a middle offset and focus the composer.
  const scrollTopBefore = await page.evaluate(() => {
    const element = window.__stateScrollEl;
    element.scrollTop = Math.round((element.scrollHeight - element.clientHeight) * 0.4);
    return element.scrollTop;
  });
  await composer.click();
  await page.keyboard.insertText("focus probe");
  await delay(300);
  const focusInComposer = () =>
    page.evaluate(() => {
      const input = document.querySelector('[data-testid="v4-composer-input"]');
      return Boolean(input && (input === document.activeElement || input.contains(document.activeElement)));
    });
  assert.equal(await focusInComposer(), true, "the composer has focus before the switch");
  // The focus-probe text stays as a draft; clicking the composer for focus does not change scroll.
  const scrollBeforeSwitch = await page.evaluate(() => window.__stateScrollEl.scrollTop);

  const domClick = async (name) => {
    await page.keyboard.press("Shift");
    await page.evaluate((label) => {
      const toolbar = document.querySelector('[data-testid="workspace-workbench-toolbar"], [data-testid="workspace-header"]');
      const button = [...(toolbar?.querySelectorAll("button") ?? [])].find((candidate) => candidate.textContent?.trim() === label);
      button?.click();
    }, name);
  };
  const toCode = await collectFrames("state-chat-to-code", () => domClick("Code"));
  const toChat = await collectFrames("state-code-to-chat", () => domClick("Chat"));
  assert.equal(toCode.blank.length + toChat.blank.length, 0, "no blank frame in the state round trip");
  await delay(300);
  const after = await page.evaluate((text) => {
    const same = document.contains(window.__stateDisclosure);
    // A virtualized row may be re-rendered; the disclosure with the same text must keep its state.
    const current = same
      ? window.__stateDisclosure
      : [...document.querySelectorAll('[data-testid="v4-timeline"] [aria-expanded]')].find((candidate) => (candidate.textContent ?? "").replace(/\s+/gu, " ").trim().slice(0, 120) === text);
    return {
      sameScrollElement: document.contains(window.__stateScrollEl),
      scrollTop: window.__stateScrollEl.scrollTop,
      sameDisclosure: same,
      disclosure: current?.getAttribute("aria-expanded") ?? null,
    };
  }, disclosure.text);
  const focusAfter = await focusInComposer();
  receipt.stateLeg = { facts, disclosure, scrollTopBefore, scrollBeforeSwitch, after, focusAfter };
  assert.equal(after.sameScrollElement, true, "the conversation scroller was not remounted");
  assert.ok(Math.abs(after.scrollTop - scrollBeforeSwitch) <= 2, `scroll offset kept (${scrollBeforeSwitch} -> ${after.scrollTop})`);
  assert.equal(after.disclosure, disclosure.after, "the tool disclosure kept its expanded state");
  assert.equal(focusAfter, true, "the composer kept focus across Chat -> Code -> Chat");
  check(`state: scroll offset ${scrollBeforeSwitch}px of ${facts.scrollHeight - facts.clientHeight}px kept, composer focus kept, transcript disclosure "${disclosure.text.slice(0, 60)}" kept aria-expanded=${disclosure.after} (disclosure node ${after.sameDisclosure ? "kept" : "re-rendered"}) across Chat -> Code -> Chat`);
  // Clear the probe draft for the next legs.
  await composer.click();
  await page.keyboard.press("Meta+A");
  await page.keyboard.press("Backspace");
}

export async function runMoveLeg({ page, collectFrames, check, receipt }) {
  const tabs = page.locator('[data-panel][id="browser"] [role="tab"]');
  // Empty groups show a tool chooser; open two tools in the first group so it has tabs to move.
  for (const tool of ["Whiteboard", "Find in files"]) {
    if ((await tabs.count()) >= 2) break;
    await page.locator('[data-panel][id="browser"]').getByRole("button", { name: tool, exact: true }).first().click();
    await delay(800);
  }
  const groupsBefore = await page.locator("[data-side-pane-group-bar]").count();
  const tabCount = await tabs.count();
  assert.ok(tabCount >= 1, "the side pane shows a tab");
  await page.evaluate(() => {
    window.__movePaneEl = document.querySelector('[data-panel][id="browser"]');
  });
  let moveItem;
  for (let index = 0; index < tabCount && !moveItem; index += 1) {
    await tabs.nth(index).click({ button: "right" });
    const item = page.getByTestId("side-pane-move-tab").first();
    if (await item.isVisible().catch(() => false)) moveItem = { item, index, label: (await item.innerText()).trim(), tab: (await tabs.nth(index).innerText()).trim() };
    else await page.keyboard.press("Escape");
  }
  assert.ok(moveItem, "a side-pane tab offers a move to another group");
  const move = await collectFrames("move-tab", () => moveItem.item.click());
  assert.equal(move.blank.length, 0, "moving a panel paints no blank frame");
  const groupsAfter = await page.locator("[data-side-pane-group-bar]").count();
  const kept = await page.evaluate(() => document.querySelector('[data-panel][id="browser"]') === window.__movePaneEl);
  receipt.moveLeg = { tab: moveItem.tab, label: moveItem.label, groupsBefore, groupsAfter, paneKept: kept };
  assert.equal(kept, true, "the side pane panel element survives the move");
  check(`move: "${moveItem.label}" on tab "${moveItem.tab}" (groups ${groupsBefore} -> ${groupsAfter}): no blank frame, side pane element retained`);
}
