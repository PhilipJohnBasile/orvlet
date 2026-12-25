// Real desktop acceptance for UI flicker on Chat/Code and side-pane transitions
// (specs/editor-workspace.md: transitions paint no blank frame and preserve DOM
// identity and saved split sizes). A requestAnimationFrame sampler records, for
// every painted frame of each transition, whether the conversation and the side
// pane are visible and which layout identity the body panel group carries.
// A final hide/restore leg (ui-flicker-hide-restore-helpers.mjs) records remount,
// blank-frame and restore-duration data across a real BrowserWindow hide/show;
// the spec states no bound for hide/show, so only crash/draft are asserted there.
//
// Run (after building the desktop agent CLI and packages/desktop):
//   node --import tsx tests/fixtures/ui-flicker-real-app.mjs
//
// Pixel/layout instruments (ui-flicker-pixels-helpers.mjs) add, per transition, the composited
// frames from a Chromium screencast (white/black flash detection), layout-shift entries and
// one-frame width bounces/overshoots from the rAF samples. ORVLET_FLICKER_THEME=light|dark picks
// the app theme (default dark, where a white flash is most visible); ORVLET_TEST_OUT_DIR receives
// receipt-<theme>.json with every number. ORVLET_FLICKER_RECORD_ONLY=1 records the pixel/layout
// numbers without failing on them (baseline runs).
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";
import { runHideRestoreLeg } from "./ui-flicker-hide-restore-helpers.mjs";
import { runMoveLeg, runStateLeg } from "./ui-flicker-state-helpers.mjs";
import { analyzeFlash, analyzeJumps, installLayoutShiftObserver, startFrameCapture } from "./ui-flicker-pixels-helpers.mjs";
import { clickSidePaneSplit } from "./side-pane-split.mjs";

const THEME = process.env.ORVLET_FLICKER_THEME === "light" ? "light" : "dark";
const RECORD_ONLY = process.env.ORVLET_FLICKER_RECORD_ONLY === "1";
// ORVLET_FLICKER_GPU=1 runs with GPU compositing (the product default) instead of the
// fixtures' usual --disable-gpu software path, so raster-latency frames can be told apart.
const GPU = process.env.ORVLET_FLICKER_GPU === "1";
const TAG = `${THEME}${GPU ? "-gpu" : ""}`;
const DRAFT = "row 1609 unsent draft";

// The state leg asks for one tool call (Glob) so the transcript has a tool disclosure.
const model = await startScriptedModel((text, body, offersTools) => {
  if (!offersTools) return undefined;
  const last = (body.messages ?? []).at(-1);
  if (text.includes("TOOL-STATE") && last?.role !== "tool") return { toolCall: { id: "g1", name: "Glob", arguments: { pattern: "*" } } };
  return { text: "flicker fixture reply" };
});
const s = await launchDesktop({
  modelPort: model.port,
  name: "ui-flicker",
  disableGpu: !GPU,
  launchTimeoutMs: 180_000,
  watchdogMs: 600_000,
  extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" },
  setting: {
    themePreference: THEME === "dark" ? "orvlet-dark" : "orvlet-light",
    voiceInputEnabled: false,
    voiceConversationApprovals: false,
    computerUseEnabled: false,
    companionPetEnabled: false,
  },
});
const outDir = process.env.ORVLET_TEST_OUT_DIR ?? join(s.home, "evidence");
await mkdir(outDir, { recursive: true });
const receipt = { theme: THEME, gpu: GPU, recordOnly: RECORD_ONLY, transitions: [], pixelFailures: [], checks: [] };
let capture;
let shifts;
const page = s.page;
const checks = [];
const check = (text) => {
  checks.push(text);
  receipt.checks.push(text);
  console.log(`CHECK ${text}`);
};

async function installSampler() {
  await page.evaluate(() => {
    const w = window;
    w.__flickerFrames = [];
    w.__flickerSampling = true;
    const sample = () => {
      if (!w.__flickerSampling) return;
      const group = document.querySelector('[data-workspace-body-panel-group="true"]');
      const conversation = document.querySelector('[data-panel][id="conversation-column"]');
      const pane = document.querySelector('[data-panel][id="browser"]');
      const describe = (el) => {
        if (!el) return { present: false, width: 0, opacity: 0, display: "none" };
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return {
          present: true,
          width: Math.round(rect.width),
          opacity: Number(style.opacity),
          display: style.display,
          flexGrow: style.flexGrow,
          flexBasis: style.flexBasis,
          flexShrink: style.flexShrink,
        };
      };
      // Row 1609: panel elements alone can look "visible" while their inner
      // content is still missing (first-open latch). Record content too.
      const paneFrame = pane?.querySelector('[data-workspace-side-frame="true"]');
      w.__flickerFrames.push({
        t: Math.round(performance.now()),
        groupId: group?.id ?? null,
        codeFocus: group?.getAttribute("data-workspace-code-focus") === "true",
        conversation: describe(conversation),
        pane: describe(pane),
        paneHasContent: Boolean(paneFrame && paneFrame.textContent.trim().length > 0),
        conversationHasLeaf: Boolean(document.querySelector("[data-v4-pane-anchor]")),
      });
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
}

async function collectFrames(label, action, settleMs = 900) {
  await capture.reset();
  await shifts.collect();
  await page.evaluate(() => {
    window.__flickerFrames = [];
  });
  await action();
  await delay(settleMs);
  const frames = await page.evaluate(() => window.__flickerFrames);
  const composited = capture.take();
  const flash = analyzeFlash(composited);
  const layoutShift = await shifts.collect();
  const jumps = {
    conversation: analyzeJumps(frames.map((f) => (f.conversation.present ? f.conversation.width : 0))),
    pane: analyzeJumps(frames.map((f) => (f.pane.present ? f.pane.width : 0))),
  };
  receipt.transitions.push({ label, rafFrames: frames.length, flash, layoutShift, jumps });
  console.log(
    `PIXELS ${label}: ${JSON.stringify({
      composited: flash.frames,
      flashFrames: flash.flashFrames.length,
      maxOutOfRange: flash.maxOutOfRange,
      lumaRange: flash.lumaRange,
      shift: layoutShift.totalWithoutRecentInput,
      shiftAll: layoutShift.total,
      bounces: jumps.conversation.bounces + jumps.pane.bounces,
      overshoots: jumps.conversation.overshoots + jumps.pane.overshoots,
      snaps: jumps.conversation.snapInAnimation + jumps.pane.snapInAnimation,
    })}`,
  );
  const problems = [];
  if (flash.flashFrames.length > 0) problems.push(`${flash.flashFrames.length} flash frame(s) ${JSON.stringify(flash.flashFrames.slice(0, 3))}`);
  if (jumps.conversation.bounces + jumps.pane.bounces > 0) problems.push(`one-frame width bounce ${JSON.stringify(jumps)}`);
  if (jumps.conversation.overshoots + jumps.pane.overshoots > 0) problems.push(`width overshoot ${JSON.stringify(jumps)}`);
  if (jumps.conversation.snapInAnimation + jumps.pane.snapInAnimation > 0) {
    problems.push(`snap inside an animated resize ${JSON.stringify({ conversation: jumps.conversation.runs, pane: jumps.pane.runs })}`);
  }
  if (layoutShift.totalWithoutRecentInput > 0.01) problems.push(`layout shift without input ${layoutShift.totalWithoutRecentInput}`);
  if (problems.length > 0) receipt.pixelFailures.push({ label, problems });
  if (flash.flashFrames.length > 0 || process.env.ORVLET_FLICKER_SAVE_FRAMES === "1") {
    // Keep the composited frames of a flagged transition for the receipt (filmstrip).
    const dir = join(outDir, `frames-${TAG}-${label}`);
    await mkdir(dir, { recursive: true });
    await Promise.all(composited.map((f, i) => writeFile(join(dir, `${String(i).padStart(3, "0")}.jpg`), f.jpeg)));
  }
  const visible = (part) => part.present && part.display !== "none" && part.width > 8 && part.opacity > 0.05;
  const blank = frames.filter((f) => !visible(f.conversation) && !visible(f.pane));
  const groupIds = [...new Set(frames.map((f) => f.groupId))];
  console.log(
    `FRAMES ${label}: total=${frames.length} blank=${blank.length} groupIds=${JSON.stringify(groupIds)}`,
  );
  if (blank.length > 0) console.log(`BLANK ${label}: ${JSON.stringify(blank.slice(0, 3))}`);
  return { frames, blank, groupIds };
}

try {
  await installSampler();
  const toolbar = page.locator('[data-testid="workspace-workbench-toolbar"], [data-testid="workspace-header"]').first();
  await toolbar.waitFor({ timeout: 20_000 });
  const codeButton = toolbar.getByRole("button", { name: "Code", exact: true });
  const chatButton = toolbar.getByRole("button", { name: "Chat", exact: true });

  // Tag the conversation leaf anchor before any switch: the same DOM node
  // must survive the Chat -> Code -> Chat round trip (row 1609: no remount).
  await page.evaluate(() => {
    window.__flickerLeafAnchor = document.querySelector("[data-v4-pane-anchor]");
  });

  capture = await startFrameCapture(page);
  shifts = await installLayoutShiftObserver(page);
  // An unsent draft must survive every transition below.
  await page.getByTestId("v4-composer-input").first().click();
  await page.keyboard.insertText(DRAFT);
  const draftText = () =>
    page.getByTestId("v4-composer-input").first().innerText().then((text) => text.trim());
  assert.equal(await draftText(), DRAFT, "draft typed");

  const toCode = await collectFrames("chat-to-code", () => codeButton.click());
  assert.equal(await codeButton.getAttribute("aria-pressed"), "true", "Code is selected");
  assert.equal(toCode.blank.length, 0, "Chat -> Code paints no blank frame");
  assert.equal(toCode.groupIds.length, 1, "Chat -> Code keeps one body panel group identity");
  // First-ever pane open (Code opens it): no code-focus frame may show an
  // empty pane whose content pops in a frame later.
  const emptyCodeFrames = toCode.frames.filter((f) => f.codeFocus && !f.paneHasContent);
  console.log(`CONTENT chat-to-code: emptyCodeFrames=${emptyCodeFrames.length}`);
  assert.equal(emptyCodeFrames.length, 0, "Chat -> Code paints no empty-pane frame");
  check("Chat -> Code: no blank frame, stable group identity, pane content in first frame");

  const toChat = await collectFrames("code-to-chat", () => chatButton.click());
  assert.equal(await chatButton.getAttribute("aria-pressed"), "true", "Chat is selected");
  assert.equal(toChat.blank.length, 0, "Code -> Chat paints no blank frame");
  assert.equal(toChat.groupIds.length, 1, "Code -> Chat keeps one body panel group identity");
  const leafKept = await page.evaluate(
    () => document.querySelector("[data-v4-pane-anchor]") === window.__flickerLeafAnchor,
  );
  assert.equal(leafKept, true, "the conversation leaf anchor survives Chat -> Code -> Chat");
  assert.equal(await draftText(), DRAFT, "the unsent draft survives Chat -> Code -> Chat");
  check("Code -> Chat: no blank frame, stable group identity, conversation leaf retained, draft kept");

  // The same round trip again, now that the pane content has painted once: separates
  // first-paint costs of the very first Code open from the transition itself.
  const toCodeAgain = await collectFrames("chat-to-code-again", () => codeButton.click());
  assert.equal(toCodeAgain.blank.length, 0, "a repeated Chat -> Code paints no blank frame");
  const toChatAgain = await collectFrames("code-to-chat-again", () => chatButton.click());
  assert.equal(toChatAgain.blank.length, 0, "a repeated Code -> Chat paints no blank frame");
  check("Chat -> Code -> Chat again: no blank frame");

  // Open the side pane, tag a mounted node inside it, then close and reopen:
  // the same DOM node must survive (no remount blink / state loss).
  const toggle = page.getByTestId("side-pane-toggle").filter({ visible: true }).first();
  await toggle.waitFor({ timeout: 20_000 });
  const open = await collectFrames("open-side-pane", () => toggle.click());
  assert.equal(open.blank.length, 0, "opening the side pane paints no blank frame");
  check("open side pane: no blank frame");

  await page.evaluate(() => {
    const el = document.querySelector('[data-panel][id="browser"]');
    if (el) el.__flickerMarker = "kept";
    window.__flickerPaneEl = el;
  });

  // Split right is an icon in the tab strip at 420px and wider and an item of "More pane actions" below it.
  const splitAvailable = (await page.getByTestId("side-pane-split-right").filter({ visible: true }).count()) > 0
    || (await page.getByTestId("side-pane-more-actions").filter({ visible: true }).count()) > 0;
  if (splitAvailable) {
    const groupsBefore = await page.locator("[data-side-pane-group-bar]").count();
    const split = await collectFrames("split-right", () => clickSidePaneSplit(page, "right"));
    assert.equal(split.blank.length, 0, "splitting paints no blank frame");
    const groupsAfter = await page.locator("[data-side-pane-group-bar]").count();
    assert.ok(groupsAfter > groupsBefore, `split added a group (${groupsBefore} -> ${groupsAfter})`);
    check("split right: group added, no blank frame");
  } else {
    console.log("SKIP split-right: no visible Split right control");
  }

  const close = await collectFrames("close-side-pane", () => toggle.click());
  assert.equal(close.blank.length, 0, "closing the side pane paints no blank frame");
  const reopen = await collectFrames("reopen-side-pane", () => toggle.click());
  assert.equal(reopen.blank.length, 0, "reopening the side pane paints no blank frame");
  const kept = await page.evaluate(
    () => document.querySelector('[data-panel][id="browser"]') === window.__flickerPaneEl,
  );
  assert.equal(kept, true, "the side pane panel element survives close/reopen");
  check("close/reopen side pane: no blank frame, panel element retained");

  // One more full round trip with the pane open, the originally reported path.
  const toCode2 = await collectFrames("chat-to-code-pane-open", () => codeButton.click());
  assert.equal(toCode2.blank.length, 0, "Chat -> Code with pane open paints no blank frame");
  const toChat2 = await collectFrames("code-to-chat-pane-open", () => chatButton.click());
  assert.equal(toChat2.blank.length, 0, "Code -> Chat with pane open paints no blank frame");
  assert.equal(await draftText(), DRAFT, "the unsent draft survives every pane and mode transition");
  check("Chat <-> Code with pane open: no blank frame, draft kept");

  // v514 follow-up: move a panel to another group (needs the split above).
  await runMoveLeg({ page, collectFrames, check, receipt });

  await capture.stop();
  capture = undefined;
  receipt.pixelSummary = receipt.transitions.map((t) => ({
    label: t.label,
    composited: t.flash.frames,
    flashFrames: t.flash.flashFrames.length,
    maxOutOfRange: t.flash.maxOutOfRange,
    shiftWithoutInput: t.layoutShift.totalWithoutRecentInput,
    shiftAll: t.layoutShift.total,
    bounces: t.jumps.conversation.bounces + t.jumps.pane.bounces,
    overshoots: t.jumps.conversation.overshoots + t.jumps.pane.overshoots,
    snaps: t.jumps.conversation.snapInAnimation + t.jumps.pane.snapInAnimation,
  }));
  await writeFile(join(outDir, `receipt-${TAG}.json`), JSON.stringify(receipt, null, 2));
  if (RECORD_ONLY) {
    console.log(`RECORD_ONLY pixelFailures=${JSON.stringify(receipt.pixelFailures)}`);
  } else {
    assert.deepEqual(receipt.pixelFailures, [], "no flash frame, one-frame jump or unprompted layout shift");
    check("pixels/layout: no white/black flash frame, no one-frame width bounce or overshoot, no unprompted layout shift");
  }
  // The hide/restore leg clears the composer of the first pane; drop the draft first.
  await page.getByTestId("v4-composer-input").first().click();
  await page.keyboard.press("Meta+A");
  await page.keyboard.press("Backspace");

  // v514 follow-up: scroll, focus and tool-disclosure state across Chat -> Code -> Chat (pixel-checked).
  capture = await startFrameCapture(page);
  await runStateLeg({ page, collectFrames, check, receipt, replyText: "flicker fixture reply" });
  await capture.stop();
  capture = undefined;
  if (!RECORD_ONLY) {
    assert.deepEqual(receipt.pixelFailures, [], "no flash frame or jump in the move and state legs");
    check("pixels/layout (move and state legs): no flash frame, bounce, overshoot or unprompted layout shift");
  }
  await writeFile(join(outDir, `receipt-${TAG}.json`), JSON.stringify(receipt, null, 2));

  // Row 1609 remainder: measure (record-only) boosted-pane hide/restore cost.
  await runHideRestoreLeg({ session: s, check, replyText: "flicker fixture reply" });

  receipt.passed = true;
  await writeFile(join(outDir, `receipt-${TAG}.json`), JSON.stringify(receipt, null, 2));
  console.log(`PASS ui-flicker (${checks.length} checks)`);
} catch (error) {
  receipt.failure = error?.stack ?? String(error);
  await writeFile(join(outDir, `receipt-${TAG}.json`), JSON.stringify(receipt, null, 2)).catch(() => {});
  await page.screenshot({ path: join(outDir, `failure-${TAG}.png`) }).catch(() => {});
  throw error;
} finally {
  await capture?.stop().catch(() => {});
  await page.evaluate(() => {
    window.__flickerSampling = false;
  }).catch(() => {});
  await s.close();
  model.close();
}
