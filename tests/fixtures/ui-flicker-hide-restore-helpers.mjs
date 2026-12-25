// Row 1609 hide/restore leg for tests/fixtures/ui-flicker-real-app.mjs: measures what a
// BrowserWindow hide/show does to a split (focused, non-primary-history) chat pane — whether
// its DOM remounted, how many blank frames the restore paints, how long until the first
// content frame, and whether the unsent composer draft and scroll offset survive.
// The ledger calls this the "boosted (performance-mode) pane" tradeoff; there is no
// `boosted` identifier in packages/ui/src/v4, so this leg measures the observable pane
// state across hide/show and records numbers instead of asserting an unstated bound.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const DRAFT = "hide-restore draft keep me";

async function waitFor(read, label, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const paneIds = (page) =>
  page.$$eval("[data-pane-id]", (nodes) => nodes.map((node) => node.getAttribute("data-pane-id")));

const scrollFacts = (page, paneId) =>
  page.evaluate((id) => {
    const shell = document.querySelector(`[data-pane-id="${id}"]`);
    if (!shell) return null;
    for (const el of shell.querySelectorAll("*")) {
      const overflowY = getComputedStyle(el).overflowY;
      if ((overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight + 8) {
        return { scrollable: true, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
      }
    }
    return { scrollable: false, scrollHeight: 0, clientHeight: 0 };
  }, paneId);

/** Sends loopback turns in the only pane until its timeline can actually scroll. */
async function seedScrollableHistory(page, replyText) {
  const [firstPaneId] = await paneIds(page);
  assert.ok(firstPaneId, "a chat pane exists before seeding history");
  let facts = await scrollFacts(page, firstPaneId);
  for (let turn = 1; turn <= 10 && !facts?.scrollable; turn += 1) {
    const composer = page.getByTestId("v4-composer-input").first();
    await composer.click();
    await page.keyboard.insertText(`flicker scroll seed ${turn}`);
    await page.keyboard.press("Enter");
    await waitFor(
      async () => (await page.getByText(replyText, { exact: false }).count()) >= turn,
      `seed reply ${turn}`,
      60_000,
    );
    facts = await scrollFacts(page, firstPaneId);
  }
  return { firstPaneId, facts };
}

/** Tags both pane shells/composers/anchors plus the measured pane's scroll element. */
async function tagPanes(page, measuredId, otherId) {
  return page.evaluate(
    ([measured, other]) => {
      const find = (id) => {
        const shell = document.querySelector(`[data-pane-id="${id}"]`);
        return {
          shell,
          composer: shell?.querySelector('[data-testid="v4-composer-input"]') ?? null,
          anchor: document.querySelector(`[data-v4-pane-anchor="${id}"]`),
        };
      };
      const m = find(measured);
      const o = find(other);
      let scrollEl = null;
      if (m.shell) {
        for (const el of m.shell.querySelectorAll("*")) {
          const overflowY = getComputedStyle(el).overflowY;
          if ((overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight + 8) {
            scrollEl = el;
            break;
          }
        }
      }
      const tags = { ...m, otherShell: o.shell, otherComposer: o.composer, scrollEl };
      for (const el of Object.values(tags)) if (el) el.__hideRestoreMarker = "kept";
      window.__hideRestore = tags;
      let scrollTopBefore = null;
      if (scrollEl) {
        scrollEl.scrollTop = Math.min(80, scrollEl.scrollHeight - scrollEl.clientHeight);
        scrollTopBefore = scrollEl.scrollTop;
      }
      return {
        measuredShell: Boolean(m.shell),
        measuredComposer: Boolean(m.composer),
        measuredAnchor: Boolean(m.anchor),
        otherShell: Boolean(o.shell),
        scrollable: Boolean(scrollEl),
        scrollTopBefore,
        scrollHeight: scrollEl?.scrollHeight ?? 0,
        clientHeight: scrollEl?.clientHeight ?? 0,
      };
    },
    [measuredId, otherId],
  );
}

export function frameMetrics(frames, vis) {
  const visible = (part) =>
    part.present && part.display !== "none" && part.width > 8 && part.opacity > 0.05;
  const timed = frames.filter((f) => typeof f.t === "number");
  let maxFrameGapMs = 0;
  for (let i = 1; i < timed.length; i += 1) {
    maxFrameGapMs = Math.max(maxFrameGapMs, timed[i].t - timed[i - 1].t);
  }
  const afterVisible =
    vis?.visibleAt != null ? timed.filter((f) => f.t >= vis.visibleAt) : timed;
  const firstContent = afterVisible.find((f) => visible(f.conversation) && f.conversationHasLeaf);
  return {
    total: frames.length,
    afterShow: afterVisible.length,
    blankAfterShow: afterVisible.filter((f) => !visible(f.conversation) && !visible(f.pane)).length,
    leaflessAfterShow: afterVisible.filter((f) => !f.conversationHasLeaf).length,
    duringHidden:
      vis?.hiddenAt != null && vis?.visibleAt != null
        ? timed.filter((f) => f.t >= vis.hiddenAt && f.t < vis.visibleAt).length
        : null,
    maxFrameGapMs,
    restoreMsRenderer:
      firstContent && vis?.visibleAt != null ? Math.round(firstContent.t - vis.visibleAt) : null,
  };
}

/**
 * Boosts the workbench to two panes (Chat layout -> Split right), drafts + scrolls the
 * history pane, hides the real BrowserWindow and shows it again, recording remount/frame
 * evidence. Asserts only what specs/editor-workspace.md already states (mounted contents
 * and drafts are preserved; the renderer must not crash); blank-frame and remount counts
 * for hide/show have no stated bound, so they are recorded as data in the HIDE_RESTORE line.
 */
export async function runHideRestoreLeg({ session, check, replyText = "flicker fixture reply" }) {
  const { app, page } = session;
  const { firstPaneId, facts } = await seedScrollableHistory(page, replyText);
  console.log(`HIDE_RESTORE_SEED scrollable=${Boolean(facts?.scrollable)} pane=${firstPaneId}`);

  await page.getByRole("button", { name: "Chat layout" }).click();
  await page.getByTestId("v4-split-open").click();
  const ids = await waitFor(async () => {
    const current = await paneIds(page);
    return current.length === 2 ? current : null;
  }, "two panes after Split right");
  const otherId = ids.find((id) => id !== firstPaneId) ?? ids[1];
  check(`hide/restore setup: split right produced panes ${ids.join(",")}`);

  const measured = page.locator(`[data-pane-id="${firstPaneId}"]`).first();
  const composer = measured.getByTestId("v4-composer-input");
  await composer.click();
  await page.keyboard.insertText(DRAFT);
  const draftBefore = (await composer.textContent()) ?? "";
  assert.match(draftBefore, new RegExp(DRAFT, "u"), "the unsent draft is in the measured pane");

  const tagged = await tagPanes(page, firstPaneId, otherId);
  assert.ok(tagged.measuredShell && tagged.measuredComposer, "measured pane shell/composer tagged");
  await delay(350);
  const scrollBefore = await page.evaluate(() => window.__hideRestore?.scrollEl?.scrollTop ?? null);

  await page.evaluate(() => {
    window.__flickerFrames = [];
    window.__hideRestoreVis = { hiddenAt: null, visibleAt: null, events: 0 };
    if (!window.__hideRestoreVisInstalled) {
      window.__hideRestoreVisInstalled = true;
      document.addEventListener("visibilitychange", () => {
        const vis = window.__hideRestoreVis;
        vis.events += 1;
        if (document.visibilityState === "hidden") vis.hiddenAt = performance.now();
        else vis.visibleAt = performance.now();
      });
    }
  });

  const hidden = await app.evaluate(({ BrowserWindow }) => {
    const win =
      BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.isVisible()) ??
      BrowserWindow.getAllWindows()[0];
    if (!win) return null;
    win.hide();
    return { id: win.id, visibleAfterHide: win.isVisible() };
  });
  assert.ok(hidden && hidden.visibleAfterHide === false, "BrowserWindow.hide() hid the window");
  const hiddenAtWall = Date.now();
  await delay(700);

  const showStartedWall = Date.now();
  const visibleAfterShow = await app.evaluate(({ BrowserWindow }, id) => {
    const win = BrowserWindow.fromId(id);
    win?.show();
    return win ? win.isVisible() : null;
  }, hidden.id);
  assert.equal(visibleAfterShow, true, "BrowserWindow.show() restored the window");
  await composer.waitFor({ state: "visible", timeout: 15_000 });
  const restoreMsWall = Date.now() - showStartedWall;
  const hiddenMsWall = showStartedWall - hiddenAtWall;
  await delay(1500);

  const crashed = await app.evaluate(
    ({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.webContents.isCrashed() ?? null,
    hidden.id,
  );
  const after = await page.evaluate(([measuredId, other]) => {
    const tags = window.__hideRestore ?? {};
    const shellNow = document.querySelector(`[data-pane-id="${measuredId}"]`);
    const composerNow = shellNow?.querySelector('[data-testid="v4-composer-input"]') ?? null;
    const otherNow = document.querySelector(`[data-pane-id="${other}"]`);
    let scrollTopAfter = tags.scrollEl?.scrollTop ?? null;
    if (scrollTopAfter === null && shellNow) {
      for (const el of shellNow.querySelectorAll("*")) {
        const overflowY = getComputedStyle(el).overflowY;
        if (overflowY === "auto" || overflowY === "scroll") {
          scrollTopAfter = el.scrollTop;
          break;
        }
      }
    }
    return {
      frames: window.__flickerFrames ?? [],
      vis: window.__hideRestoreVis ?? null,
      shellSame: shellNow !== null && shellNow === tags.shell,
      composerSame: composerNow !== null && composerNow === tags.composer,
      anchorSame:
        document.querySelector(`[data-v4-pane-anchor="${measuredId}"]`) === (tags.anchor ?? null),
      otherShellSame: otherNow !== null && otherNow === tags.otherShell,
      scrollElSame: Boolean(tags.scrollEl && shellNow?.contains(tags.scrollEl)),
      markerKept: tags.shell?.__hideRestoreMarker === "kept" && shellNow === tags.shell,
      scrollTopAfter,
    };
  }, [firstPaneId, otherId]);

  const draftAfter = (await composer.textContent().catch(() => "")) ?? "";
  const metrics = {
    measuredPaneId: firstPaneId,
    otherPaneId: otherId,
    tagged,
    frames: frameMetrics(after.frames, after.vis),
    visibility: after.vis,
    hiddenMsWall,
    restoreMsWall,
    remounted: !(after.shellSame && after.composerSame),
    identity: {
      shellSame: after.shellSame,
      composerSame: after.composerSame,
      anchorSame: after.anchorSame,
      otherShellSame: after.otherShellSame,
      scrollElSame: after.scrollElSame,
      markerKept: after.markerKept,
    },
    draftPreserved: draftAfter.includes(DRAFT),
    scroll: {
      scrollable: tagged.scrollable,
      before: scrollBefore,
      after: after.scrollTopAfter,
      delta:
        scrollBefore !== null && after.scrollTopAfter !== null
          ? after.scrollTopAfter - scrollBefore
          : null,
    },
    rendererCrashed: crashed,
    pageErrors: session.pageErrors?.length ?? null,
  };
  console.log(`HIDE_RESTORE ${JSON.stringify(metrics)}`);

  assert.equal(crashed, false, "the renderer did not crash across hide/show");
  assert.equal(metrics.draftPreserved, true, "the unsent draft survived hide/show");
  check(
    `hide/restore: no renderer crash, draft preserved (remounted=${metrics.remounted}, ` +
      `blankAfterShow=${metrics.frames.blankAfterShow}, restoreMsWall=${restoreMsWall})`,
  );
  return metrics;
}
