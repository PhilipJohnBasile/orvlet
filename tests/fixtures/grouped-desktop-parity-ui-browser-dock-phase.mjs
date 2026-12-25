import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BROWSER_SUBAGENT_MARKER, BROWSER_SUBAGENT_TOOL_NAMES } from "./browser-subagent-model.mjs";
import {
  installGuestLifecycleProbe,
  readGuestLifecycleProbe,
} from "./grouped-desktop-parity-ui-browser-diagnostics.mjs";

function isTerminalTab(tab) {
  return tab.id === "terminal" || tab.id.startsWith("terminal:") || /terminal/iu.test(tab.title);
}

async function approveBrowserWhileRunning(runtime, timeoutMs = 180_000) {
  const end = Date.now() + timeoutMs;
  const approvalBadges = new Set();
  let approvals = 0;
  while (Date.now() < end) {
    const final = runtime.page.getByText(/BROWSER_SUBAGENT_E2E_(?:COMPLETE|FAILED)/u).last();
    if (await final.count()) {
      return {
        approvals,
        approvalBadges: [...approvalBadges],
        finalText: await final.innerText(),
      };
    }
    const badges = runtime.page.locator('[data-interaction-origin-badge="subagent"]');
    if (await badges.count()) {
      const label = await badges.last().getAttribute("title");
      if (label) approvalBadges.add(label);
    }
    const option = runtime.page
      .getByTestId("permission-panel")
      .locator('[data-permission-option-kind="allowOnce"]');
    if (await option.count()) {
      assert.equal(
        await runtime.page
          .getByTestId("permission-panel")
          .getByText(/Allow browser steps on /u)
          .count(),
        0,
        "subagent approval has no persistent per-site grant",
      );
      await option.first().focus();
      await option.first().press("Enter");
      approvals += 1;
      await delay(200);
    }
    await delay(100);
  }
  throw new Error("Timed out waiting for the browser subagent result");
}

export async function runBrowserAndDockPhase(runtime) {
  await runtime.phase("row-94-browser-subagent");
  await installGuestLifecycleProbe(runtime.app);
  await runtime.ensureSidePaneOpen();
  await runtime.addSidePaneTab("browser");
  await runtime.waitFor(
    async () =>
      (await runtime.tabLayout()).some(
        (tab) => tab.id.includes("browser") || tab.title.toLowerCase().includes("browser"),
      ),
    "visible Browser side pane tab",
  );
  const browserAddress = runtime.page.getByTestId("browser-address-input");
  await browserAddress.fill(runtime.pageUrl);
  await browserAddress.press("Enter");
  const browserGuest = await runtime.findGuest(
    { exactUrl: runtime.pageUrl },
    "Browser UI fixture page guest",
  );
  runtime.browserGuestId = browserGuest.id;
  const browserDomBeforeAgent = await runtime.guest(
    runtime.browserGuestId,
    `({ url: location.href, title: document.title, heading: document.querySelector('h1')?.innerText ?? null })`,
  );
  assert.deepEqual(browserDomBeforeAgent, {
    url: runtime.pageUrl,
    title: "Grouped acceptance fixture",
    heading: "Before click",
  });
  await runtime.send(
    `/browser ${runtime.pageUrl} Inspect the DOM snapshot, click the Change heading button, and verify the heading becomes After click. ${BROWSER_SUBAGENT_MARKER}`,
  );
  const browserApproval = await approveBrowserWhileRunning(runtime);
  const browserPassed = /BROWSER_SUBAGENT_E2E_COMPLETE/u.test(browserApproval.finalText);
  const browserFailure = runtime.flow.browserFailure ?? browserApproval.finalText;
  const browserRendererAttachment = await runtime.page.locator("webview").evaluateAll((elements) =>
    elements.map((element) => {
      let webContentsId = null;
      let webContentsIdError;
      if (typeof element.getWebContentsId === "function") {
        try {
          webContentsId = element.getWebContentsId();
        } catch (error) {
          webContentsIdError = error instanceof Error ? error.message : String(error);
        }
      }
      return {
        src: element.getAttribute("src"),
        webContentsId,
        ...(webContentsIdError ? { webContentsIdError } : {}),
        sidePaneTabId: element.closest("[data-side-pane-tab-id]")?.dataset.sidePaneTabId ?? null,
      };
    }),
  );
  const browserScreenshot = join(
    runtime.output,
    browserPassed ? "row-94-browser.png" : "row-94-browser-failed.png",
  );
  await runtime.page.screenshot({ path: browserScreenshot, fullPage: true });
  const browserScopeDiagnostics = await runtime.readBrowserDiagnostics();
  if (browserPassed) {
    assert.ok(browserApproval.approvals > 0);
    assert.ok(
      browserApproval.approvalBadges.includes("Request from subagent: browser"),
      JSON.stringify(browserApproval.approvalBadges),
    );
    assert.ok(runtime.flow.parentDelegated);
    assert.ok(runtime.flow.browserRequests.length > 0);
    assert.equal(runtime.flow.skillCalls, 3);
    assert.equal(runtime.flow.browserStep, 6);
    assert.equal(runtime.flow.browserFailure, undefined);
    assert.equal(runtime.flow.browserObservations.targetTab?.url, runtime.pageUrl);
    assert.match(runtime.flow.browserObservations.beforeSnapshot, /Before click/u);
    assert.match(runtime.flow.browserObservations.beforeSnapshot, /Change heading/u);
    assert.match(runtime.flow.browserObservations.afterSnapshot, /After click/u);
    assert.ok(
      runtime.flow.browserToolSets.every(
        (names) => names.join(",") === BROWSER_SUBAGENT_TOOL_NAMES.join(","),
      ),
      JSON.stringify(runtime.flow.browserToolSets),
    );
    const browserDomBeforeDock = await runtime.guest(
      runtime.browserGuestId,
      `({ url: location.href, title: document.title, heading: document.querySelector('h1')?.innerText ?? null })`,
    );
    assert.deepEqual(browserDomBeforeDock, {
      url: runtime.pageUrl,
      title: "Grouped acceptance fixture",
      heading: "After click",
    });
    runtime.report.checks.push(
      "/browser used a browser-only child, loaded its skills, received allow-once approval and changed the localhost DOM",
    );
  } else {
    runtime.report.rowFailures.push({ row: "94", failure: browserFailure });
  }
  await runtime.writeReceipt("row-94", {
    buildProvenance: runtime.buildProvenance,
    passed: browserPassed,
    ...(browserPassed ? {} : { failure: browserFailure }),
    approval: {
      count: browserApproval.approvals,
      labels: browserApproval.approvalBadges,
      finalText: browserApproval.finalText,
      noPerSiteGrant: browserPassed,
    },
    parentDelegated: runtime.flow.parentDelegated,
    childSkillCalls: runtime.flow.skillCalls,
    childToolSets: runtime.flow.browserToolSets,
    browserCalls: runtime.flow.browserToolCalls.map(({ title }) => title),
    targetTab: runtime.flow.browserObservations.targetTab,
    observations: runtime.flow.browserObservations,
    scopeDiagnostics: browserScopeDiagnostics,
    guestLifecycle: await readGuestLifecycleProbe(runtime.app),
    browserGuest: {
      id: runtime.browserGuestId,
      type: browserGuest.type,
      url: browserGuest.url,
    },
    browserRendererAttachment,
    screenshot: browserScreenshot,
  });

  const browserGuestAtDockStart = await runtime.findGuest(
    { exactUrl: runtime.pageUrl },
    "Browser guest before dock interaction",
  );
  runtime.browserGuestId = browserGuestAtDockStart.id;
  await runtime.phase("row-421-dock-regions-and-restart");
  await runtime.ensureSidePaneOpen();
  await runtime.addSidePaneTab("terminal");
  const tabsWithExpectedPreview = await runtime.tabLayout();
  assert.ok(
    tabsWithExpectedPreview.some((tab) => tab.title.includes(runtime.fileName)),
    `PreviewPane file tab is absent: ${JSON.stringify(tabsWithExpectedPreview)}`,
  );
  assert.ok(
    tabsWithExpectedPreview.some(isTerminalTab),
    `Terminal tab is absent: ${JSON.stringify(tabsWithExpectedPreview)}`,
  );
  assert.ok(
    tabsWithExpectedPreview.some(
      (tab) => tab.id.includes("browser") || tab.title.toLowerCase().includes("browser"),
    ),
    `Browser tab is absent: ${JSON.stringify(tabsWithExpectedPreview)}`,
  );

  const startDock = await runtime.dockValue();
  const dockTransitions = [];
  for (const target of ["left", "right", "left"]) {
    if ((await runtime.dockValue()) !== target) await runtime.switchDock();
    await runtime.waitFor(
      async () => (await runtime.dockValue()) === target,
      `side pane dock ${target}`,
    );
    const guestStillOpen = await runtime.app.evaluate(({ webContents }, id) => {
      const contents = webContents.fromId(id);
      return contents && !contents.isDestroyed()
        ? { id: contents.id, url: contents.getURL() }
        : null;
    }, runtime.browserGuestId);
    assert.deepEqual(guestStillOpen, { id: runtime.browserGuestId, url: runtime.pageUrl });
    const order = await runtime.page.evaluate(() => {
      const browser = document.querySelector('[data-panel][id="browser"]');
      const conversation = document.querySelector('[data-panel][id="conversation-column"]');
      return {
        browserLeft: browser?.getBoundingClientRect().left ?? null,
        conversationLeft: conversation?.getBoundingClientRect().left ?? null,
      };
    });
    if (order.browserLeft !== null && order.conversationLeft !== null) {
      assert.equal(target === "left", order.browserLeft < order.conversationLeft);
    }
    dockTransitions.push({ target, guest: guestStillOpen, panelOrder: order });
  }

  const previewTab = runtime.page
    .locator("[data-side-pane-tab-id]")
    .filter({ hasText: runtime.fileName })
    .first();
  await previewTab.click({ button: "right" });
  await runtime.page.getByTestId("side-pane-move-tab").click();
  await runtime.page.getByTestId("side-pane-region-divider").waitFor({ timeout: 20_000 });
  const movedTabs = await runtime.tabLayout();
  const previewRegion = movedTabs.find((tab) => tab.title.includes(runtime.fileName))?.region;
  assert.equal(previewRegion, "lower");
  const ratioControl = runtime.page.getByTestId("side-pane-region-divider");
  const ratioBefore = Number(await ratioControl.getAttribute("aria-valuenow"));
  await ratioControl.focus();
  await ratioControl.press("ArrowUp");
  const ratioAfter = Number(await ratioControl.getAttribute("aria-valuenow"));
  assert.notEqual(ratioAfter, ratioBefore);
  const tabsBeforeRestart = await runtime.tabLayout();
  const storageBeforeRestart = await runtime.layoutStorage();
  const regionLayoutBeforeRestart = JSON.parse(storageBeforeRestart.regionLayout ?? "null");
  assert.equal(regionLayoutBeforeRestart?.dock, "left");
  assert.equal(regionLayoutBeforeRestart?.lowerKinds?.includes("code-viewer"), true);
  assert.ok(Math.abs(regionLayoutBeforeRestart.lowerRatio - ratioAfter / 100) < 0.011);
  const browserDomBeforeRestart = await runtime.guest(
    runtime.browserGuestId,
    `({ url: location.href, title: document.title, heading: document.querySelector('h1')?.innerText ?? null })`,
  );
  await runtime.page.screenshot({
    path: join(runtime.output, "row-421-before-restart.png"),
    fullPage: true,
  });
  await runtime.writeReceipt("row-421-before-restart", {
    buildProvenance: runtime.buildProvenance,
    startingDock: startDock,
    dockTransitions,
    tabs: tabsBeforeRestart,
    previewRegion,
    divider: { before: ratioBefore, after: ratioAfter },
    storage: storageBeforeRestart,
    browserGuest: {
      id: runtime.browserGuestId,
      url: runtime.pageUrl,
      dom: browserDomBeforeRestart,
    },
    screenshot: join(runtime.output, "row-421-before-restart.png"),
  });

  await runtime.closeApp();
  await runtime.phase("row-421-relaunch");
  await runtime.launchApp();
  const dockAfterRestart = await runtime.waitFor(async () => {
    const value = await runtime.dockValue();
    return value ? value : false;
  }, "restored dock side");
  assert.equal(dockAfterRestart, "left");
  await runtime.ensureSidePaneOpen();
  let tabsAfterRestart = await runtime.tabLayout();
  if (!tabsAfterRestart.some(isTerminalTab)) {
    await runtime.addSidePaneTab("terminal");
    tabsAfterRestart = await runtime.tabLayout();
  }
  if (!tabsAfterRestart.some((tab) => tab.title.includes(runtime.fileName))) {
    await runtime.page.getByTestId(`workspace-item-${runtime.workspace}`).hover();
    await runtime.page.getByRole("button", { name: "Show files", exact: true }).click();
    await runtime.page.getByRole("treeitem").filter({ hasText: runtime.fileName }).click();
    await runtime.page.getByTestId("preview-pane").waitFor({ timeout: 30_000 });
    tabsAfterRestart = await runtime.tabLayout();
  }
  if (
    !tabsAfterRestart.some(
      (tab) => tab.id.includes("browser") || tab.title.toLowerCase().includes("browser"),
    )
  ) {
    await runtime.addSidePaneTab("browser");
    tabsAfterRestart = await runtime.tabLayout();
  }
  const storageAfterRestart = await runtime.layoutStorage();
  const regionLayoutAfterRestart = JSON.parse(storageAfterRestart.regionLayout ?? "null");
  assert.equal(regionLayoutAfterRestart?.dock, "left");
  assert.equal(regionLayoutAfterRestart?.lowerKinds?.includes("code-viewer"), true);
  assert.ok(Math.abs(regionLayoutAfterRestart.lowerRatio - ratioAfter / 100) < 0.011);
  assert.equal(
    tabsAfterRestart.find(isTerminalTab)?.region,
    "upper",
    "terminal stays in its default region unless moved there before restart",
  );
  assert.equal(
    tabsAfterRestart.find(
      (tab) => tab.id.includes("browser") || tab.title.toLowerCase().includes("browser"),
    )?.region,
    "upper",
    "Browser reopens in the default upper region after restart",
  );
  await runtime.page.screenshot({
    path: join(runtime.output, "row-421-after-restart.png"),
    fullPage: true,
  });
  runtime.report.checks.push(
    "dock side, preview region and divider ratio survived an isolated Electron relaunch; tabs were reopened",
  );
  await runtime.writeReceipt("row-421-after-restart", {
    buildProvenance: runtime.buildProvenance,
    dock: dockAfterRestart,
    tabsReopened: tabsAfterRestart,
    storage: storageAfterRestart,
    screenshot: join(runtime.output, "row-421-after-restart.png"),
  });
}
