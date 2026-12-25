// Agent Office motion steps for tests/fixtures/agent-office-real-app.mjs (specs/agent-office.md,
// "Motion"): reduced motion (emulated prefers-reduced-motion through CDP, then Orvlet's own
// Reduce motion = On) and the hidden-tab pause, measured in the running source app.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { approveOnceIfAsked, waitFor } from "./desktop-acceptance-helpers.mjs";

/**
 * Runs steps 4c and 4d against the open task. `occupants` reads the shown office; `waitingChildRequests`
 * reads the gated agent's model request count; `PROMPT_LATE` starts one more background agent.
 * Returns the office pane locator.
 */
export async function runAgentOfficeMotionSteps({ page, home, occupants, composer, shot, check, gated, waitingChildRequests, PROMPT_LATE }) {
  let pane = page.getByTestId("agent-office-pane").filter({ visible: true });
  // 4c. Motion probes (specs/agent-office.md, "Motion"). Every requestAnimationFrame call is
  //     counted by its calling stack frame, and every draw call on the office canvas is counted.
  //     The office loop's frames are the ones seen while its motion is on in a quiet window and
  //     gone once motion is off; the global count is kept as well so nothing is hidden.
  await page.evaluate(() => {
    if (window.__officeProbe) return;
    const probe = { raf: 0, frames: {}, draws: 0 };
    window.__officeProbe = probe;
    const original = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => {
      probe.raf += 1;
      const frame = (new Error().stack ?? "").split("\n")[2]?.trim() ?? "?";
      probe.frames[frame] = (probe.frames[frame] ?? 0) + 1;
      return original(callback);
    };
    const proto = CanvasRenderingContext2D.prototype;
    for (const name of ["drawImage", "fillRect", "clearRect", "putImageData"]) {
      const method = proto[name];
      proto[name] = function (...args) {
        if (this.canvas?.closest?.('[data-testid="agent-office-scene"]')) probe.draws += 1;
        return method.apply(this, args);
      };
    }
  });
  const probeRead = () => page.evaluate(() => ({ raf: window.__officeProbe.raf, frames: { ...window.__officeProbe.frames }, draws: window.__officeProbe.draws }));
  const sceneState = () =>
    page.evaluate(() => {
      const scenes = [...document.querySelectorAll('[data-testid="agent-office-scene"]')];
      const shown = scenes.find((node) => node.getBoundingClientRect().width > 0 && node.checkVisibility?.() !== false);
      const canvas = shown?.querySelector("canvas");
      let hash = null;
      if (canvas) {
        const data = canvas.toDataURL("image/png");
        let h = 2166136261;
        for (let index = 0; index < data.length; index += 1) h = Math.imul(h ^ data.charCodeAt(index), 16777619) >>> 0;
        hash = `${data.length}:${h.toString(16)}`;
      }
      return {
        scenes: scenes.map((node) => node.getAttribute("data-motion")),
        shownMotion: shown?.getAttribute("data-motion") ?? null,
        hash,
        rootReduceMotion: document.documentElement.dataset.reduceMotion ?? null,
        mediaReduce: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      };
    });
  const diffFrames = (after, before) =>
    Object.fromEntries(Object.entries(after.frames).map(([frame, count]) => [frame, count - (before.frames[frame] ?? 0)]).filter(([, count]) => count > 0));
  /** A ~1 s window: rAF calls (global and per caller frame), office canvas draws and pixel hashes. */
  const motionWindow = async (ms = 1_000) => {
    const before = await probeRead();
    const startState = await sceneState();
    await page.waitForTimeout(ms);
    const after = await probeRead();
    const endState = await sceneState();
    return {
      ms,
      rafCalls: after.raf - before.raf,
      rafByFrame: diffFrames(after, before),
      officeDraws: after.draws - before.draws,
      hashStart: startState.hash,
      hashEnd: endState.hash,
      pixelsSame: startState.hash !== null && startState.hash === endState.hash,
      state: endState,
    };
  };
  const officeRaf = (measured, officeFrames) => Object.entries(measured.rafByFrame).filter(([frame]) => officeFrames.has(frame)).reduce((sum, [, count]) => sum + count, 0);
  const selectOfficeTab = async () => {
    await page.locator("[data-side-pane-tab-id]").filter({ hasText: "Agent Office" }).first().click();
    pane = page.getByTestId("agent-office-pane").filter({ visible: true });
    await pane.waitFor({ timeout: 20_000 });
    await pane.getByTestId("agent-office-scene").waitFor({ timeout: 10_000 });
  };
  const setReduceMotionPreference = async (option) => {
    await page.getByTestId("task-settings-button").click();
    await page.getByTestId("settings-section-nav-appearance").click();
    await page.getByTestId("settings-appearance-control-reduceMotion").click();
    await page.getByRole("option", { name: option, exact: true }).click();
    const expected = option === "On" ? "on" : "system";
    await waitFor(
      async () => JSON.parse(await readFile(join(home, ".orvlet/v2/setting.json"), "utf8")).appearancePreferences?.reduceMotion === expected,
      `the Reduce motion preference "${option}" to persist`,
      20_000,
    );
    await page.getByTestId("settings-back-button").click();
    await page.locator("[data-side-pane-tab-id]").filter({ hasText: "Agent Office" }).first().waitFor({ timeout: 30_000 });
    await selectOfficeTab();
  };
  const cdp = await page.context().newCDPSession(page);
  const emulateReducedMotion = (value) => cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value }] });
  const waitMotion = (value) => waitFor(async () => (await sceneState()).shownMotion === value, `the office scene's data-motion="${value}"`, 10_000);

  // Baseline: motion on with a working agent seated; the office loop requests frames and the
  // working sprite's bob changes pixels.
  assert.ok(gated.some((o) => o.zone === "working"), "a working agent is seated");
  await waitMotion("on");
  await page.waitForTimeout(1_500);
  const motionOn = await motionWindow();
  assert.ok(motionOn.rafCalls > 10, `motion on requests animation frames (${motionOn.rafCalls})`);
  assert.equal(motionOn.pixelsSame, false, "with motion on the working sprite moves");

  // Reduced motion, part 1: the OS preference emulated through CDP Emulation.setEmulatedMedia.
  await emulateReducedMotion("reduce");
  await waitMotion("off");
  await page.waitForTimeout(500);
  const mediaReduced = await motionWindow();
  const officeFrames = new Set(Object.keys(motionOn.rafByFrame).filter((frame) => !(frame in mediaReduced.rafByFrame)));
  assert.equal(mediaReduced.state.mediaReduce, true, "prefers-reduced-motion: reduce is emulated");
  assert.equal(mediaReduced.rafCalls, 0, `no animation frame is requested (${JSON.stringify(mediaReduced.rafByFrame)})`);
  assert.equal(mediaReduced.officeDraws, 0, "the static pose is not redrawn without a state change");
  assert.equal(mediaReduced.pixelsSame, true, "canvas pixels stay the same");
  await shot("04c-reduced-motion-media");
  await check("Emulated prefers-reduced-motion: reduce stops the office loop: no animation frame, no redraw, unchanged pixels", {
    motionOn: { rafCalls: motionOn.rafCalls, officeDraws: motionOn.officeDraws, pixelsSame: motionOn.pixelsSame, rafByFrame: motionOn.rafByFrame },
    reduced: mediaReduced,
    officeFrames: [...officeFrames],
  });

  // Reduced motion, part 2: Orvlet's own Reduce motion = On (Settings > Appearance), with the
  // emulation cleared so only data-reduce-motion="reduce" holds the office still.
  await setReduceMotionPreference("On");
  await emulateReducedMotion("");
  await waitMotion("off");
  await page.waitForTimeout(500);
  const prefReduced = await motionWindow();
  assert.equal(prefReduced.state.mediaReduce, false, "the OS preference is no longer emulated");
  assert.equal(prefReduced.state.rootReduceMotion, "reduce", "Orvlet sets data-reduce-motion=\"reduce\"");
  assert.equal(prefReduced.rafCalls, 0, `no animation frame is requested (${JSON.stringify(prefReduced.rafByFrame)})`);
  assert.equal(prefReduced.officeDraws, 0, "the static pose is not redrawn without a state change");
  assert.equal(prefReduced.pixelsSame, true, "canvas pixels stay the same");
  // A real state change: answer the pending approval. The gated agent leaves the waiting bench and
  // the static pose is redrawn for it, still without any animation frame from the office.
  const beforeChange = await probeRead();
  const hashBeforeChange = (await sceneState()).hash;
  // Click Allow once in the chat's approval panel; if the panel still asks, press its Confirm.
  const approvalPanel = page.getByTestId("permission-panel").filter({ visible: true }).first();
  assert.ok(await approvalPanel.isVisible(), "the gated agent's approval was pending");
  await approvalPanel.locator('[data-permission-option-kind="allowOnce"]').first().click();
  await page.waitForTimeout(700);
  const confirm = page.getByTestId("permission-panel").filter({ visible: true }).getByRole("button", { name: "Confirm", exact: true });
  if (await confirm.count()) await confirm.first().click({ timeout: 5_000 }).catch(() => {});
  const moved = await waitFor(async () => {
    const list = await occupants();
    const writer = list.find((o) => /Gated writer/u.test(o.label));
    return writer && writer.zone !== "waiting" && waitingChildRequests() >= 2 ? list : false;
  }, "the approved agent to leave the waiting zone", 60_000);
  await page.waitForTimeout(800);
  const afterChange = await probeRead();
  const hashAfterChange = (await sceneState()).hash;
  const changeWindow = { rafCalls: afterChange.raf - beforeChange.raf, rafByFrame: diffFrames(afterChange, beforeChange), officeDraws: afterChange.draws - beforeChange.draws };
  assert.ok(changeWindow.officeDraws > 0, "the static pose is redrawn when state changes");
  assert.equal(officeRaf(changeWindow, officeFrames), 0, `the office requests no animation frame for the change (${JSON.stringify(changeWindow.rafByFrame)})`);
  assert.notEqual(hashAfterChange, hashBeforeChange, "the redraw shows the new seating");
  const settled = await motionWindow();
  assert.equal(settled.officeDraws, 0, "after the change the office is still again");
  assert.equal(settled.rafCalls, 0, `no animation frame after the change (${JSON.stringify(settled.rafByFrame)})`);
  assert.equal(settled.pixelsSame, true, "canvas pixels stay the same after the change");
  await shot("04d-reduced-motion-pref");
  await check("Orvlet's Reduce motion = On (data-reduce-motion=\"reduce\") keeps the office static; a real state change redraws it with no animation frame", {
    reduced: prefReduced,
    stateChange: { ...changeWindow, officeRafCalls: officeRaf(changeWindow, officeFrames), hashBeforeChange, hashAfterChange, writer: moved.find((o) => /Gated writer/u.test(o.label)) },
    settled,
  });

  // Motion back on (Reduce motion = System, no emulation).
  await setReduceMotionPreference("System");
  await waitMotion("on");
  await page.waitForTimeout(1_000);
  const resumed = await motionWindow();
  assert.ok(officeRaf(resumed, officeFrames) > 10, `motion resumes with the preference cleared (${JSON.stringify(resumed.rafByFrame)})`);
  assert.equal(resumed.state.rootReduceMotion, null, "data-reduce-motion is cleared");
  await check("Clearing Reduce motion resumes the office loop", { resumed: { ...resumed, officeRafCalls: officeRaf(resumed, officeFrames) } });

  // 4d. Hidden tab: another side-pane tab is selected and the office loop stops; a new agent starts
  //     and finishes while the office is hidden; selecting the office again resumes motion and
  //     seats from the current state.
  const occupantsBeforeHide = await occupants();
  await page.locator("[data-side-pane-tab-id]").filter({ hasText: "Helper task" }).first().click();
  await waitFor(async () => !(await page.getByTestId("agent-office-pane").filter({ visible: true }).count()), "another tab to hide the office", 10_000);
  await waitFor(async () => (await sceneState()).scenes.every((value) => value === "off"), "the hidden office's data-motion=\"off\"", 10_000);
  const hiddenStart = await probeRead();
  await page.waitForTimeout(300);
  const hiddenQuiet = await motionWindow();
  await composer.fill(PROMPT_LATE);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").filter({ visible: true }).first().click();
  await waitFor(async () => {
    await approveOnceIfAsked(page).catch(() => false);
    return (await page.getByText("Late work started.", { exact: true }).count()) > 0;
  }, "the late helper's start", 120_000);
  await page.waitForTimeout(3_000);
  const hiddenEnd = await probeRead();
  const hiddenWhole = { rafCalls: hiddenEnd.raf - hiddenStart.raf, rafByFrame: diffFrames(hiddenEnd, hiddenStart), officeDraws: hiddenEnd.draws - hiddenStart.draws };
  const hiddenScenes = (await sceneState()).scenes;
  assert.equal(hiddenQuiet.rafCalls, 0, `no animation frame while hidden (${JSON.stringify(hiddenQuiet.rafByFrame)})`);
  assert.equal(officeRaf(hiddenWhole, officeFrames), 0, `the office requests no animation frame while hidden, even as a new agent runs (${JSON.stringify(hiddenWhole.rafByFrame)})`);
  await shot("04e-hidden-tab");
  await selectOfficeTab();
  await waitMotion("on");
  const lateSeated = await waitFor(async () => {
    const list = await occupants();
    const late = list.find((o) => /Late helper/u.test(o.label));
    return late && late.zone === "done" ? list : false;
  }, "the late helper to be seated from the current state", 60_000);
  await page.waitForTimeout(1_500);
  const shownAgain = await motionWindow();
  assert.ok(officeRaf(shownAgain, officeFrames) > 10, `motion resumes when the office is selected again (${JSON.stringify(shownAgain.rafByFrame)})`);
  for (const before of occupantsBeforeHide) {
    assert.ok(lateSeated.some((o) => o.key === before.key), `${before.label} is still seated`);
  }
  assert.ok((await pane.getByTestId("agent-office-roster").innerText()).includes("Late helper"), "the roster lists the agent that ran while hidden");
  await page.waitForTimeout(3_000);
  await shot("04f-shown-again");
  await check("A hidden office tab requests no animation frame; selecting it again resumes motion and seats from the current state", {
    hiddenScenes,
    hiddenQuiet,
    hiddenWhole: { ...hiddenWhole, officeRafCalls: officeRaf(hiddenWhole, officeFrames) },
    shownAgain: { ...shownAgain, officeRafCalls: officeRaf(shownAgain, officeFrames) },
    occupantsBeforeHide,
    seatedAfter: lateSeated,
  });
  await cdp.detach().catch(() => {});
  return pane;
}
