// UI council screenshot capture (specs/ui-council-hill-climb.md): fixed screenshot set for a climb
// round — conversation window after one exchange, then Settings. Scripted fixture model only.
// Run: ORVLET_TEST_OUT_DIR=/tmp/orvlet-ui-council/r2-after node --import tsx tests/fixtures/ui-council-capture.mjs
import { runRealApp, sendMessage, waitFor } from "./trd-real-app-common.mjs";

await runRealApp({
  name: "ui-council-capture",
  scope: "Source Electron app on a disposable profile: fixed UI council screenshots (conversation, settings)",
  // Climb 7 scores the settled workspace: the one-time settings notice is dismissed, as it is
  // after the first view. ORVLET_TEST_THEME=dark captures the same fixed set in the dark theme.
  settings: {
    settingsSyncFirstRunPromptHandled: true,
    settingsMigrationBannerDismissed: true,
    themePreference: process.env.ORVLET_TEST_THEME === "dark" ? "orvlet-dark" : "orvlet-light",
  },
  script: [{ text: ["A green build signifies a successful compilation or deployment process with no errors detected during testing or validation."] }],
  async run({ page, check, shot }) {
    // Leave the pointer over neutral chrome before every frame: an incidental hover left by the
    // previous click otherwise reads as a selected or stuck state in the judged screenshot.
    const neutralPointer = async () => {
      await page.evaluate(() => window.getSelection()?.removeAllRanges());
      await page.mouse.move(2, 2);
      await page.waitForTimeout(150);
    };
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 60_000 });
    await page.waitForTimeout(700);
    await neutralPointer();
    await shot("01-draft");
    await check("Draft screenshot captured", {});
    // sendMessage waits with exact text matching, so the awaited answer is the whole scripted sentence.
    await sendMessage(
      page,
      "In one sentence, what does a green build mean?",
      "A green build signifies a successful compilation or deployment process with no errors detected during testing or validation.",
      240_000,
    );
    // Score the settled turn, not the transient "answer complete while checks load" frame.
    await waitFor(
      async () => {
        const summary = page.getByTestId("task-walkthrough-summary");
        if ((await summary.count()) === 0) return true;
        const text = await summary.innerText().catch(() => "");
        return !text.includes("Reviewing activity") && !text.includes("Checking activity");
      },
      "activity settled",
      30_000,
    ).catch(() => undefined);
    await page.waitForTimeout(1500);
    await neutralPointer();
    await shot("02-conversation");
    await check("Conversation screenshot captured after one exchange", {});
    // Control grouping (specs/composer-controls.md): the conversation composer with its
    // Options popover open — one primary row plus the labelled Options button.
    await page.getByTestId("v4-composer-options").click();
    await page.getByTestId("v4-composer-options-panel").waitFor({ state: "visible", timeout: 30_000 });
    await page.waitForTimeout(600);
    await neutralPointer();
    await shot("03-options-open");
    await page.keyboard.press("Escape");
    await page.getByTestId("v4-composer-options-panel").waitFor({ state: "hidden", timeout: 30_000 });
    await check("Conversation Options popover screenshot captured and dismissed", {});
    await page.getByTestId("task-settings-button").click();
    await page.getByText("Back to workspace").waitFor({ timeout: 30_000 });
    await neutralPointer();
    await shot("04-settings");
    const frame = page.locator("[data-settings-page-frame]").first();
    const frameBox = await frame.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const main = element.parentElement?.getBoundingClientRect();
      return { x: box.x, width: box.width, mainX: main?.x ?? null, mainWidth: main?.width ?? null };
    });
    await check("Settings frame and page index", {
      frameClass: (await frame.getAttribute("class")) ?? "",
      pageIndexCount: await page.getByTestId("settings-page-index").count(),
      frameBox,
    });
    const activeNav = page.locator('[aria-current="page"]');
    await check("Settings screenshot captured; one nav item is aria-current", {
      ariaCurrentCount: await activeNav.count(),
      ariaCurrentLabel: (await activeNav.first().getAttribute("aria-label")) ?? "",
    });
    // Discoverability (specs/feature-discoverability.md): the A–Z index opens, filters, and its
    // Voice row (a surface-homed section) navigates; the sidebar destinations are labeled rows.
    await page.getByTestId("settings-index-open").click();
    await page.getByTestId("settings-index-search").fill("voice");
    await page.getByTestId("settings-index-row-voice").waitFor({ timeout: 15_000 });
    // Occluded fixture windows can crawl CSS transitions; give the 150ms color fade wall time.
    await page.waitForTimeout(6000);
    const navClasses = await page.evaluate(() => {
      const read = (testid) => {
        const el = document.querySelector(`[data-testid="${testid}"]`);
        return el ? { class: el.className, bg: getComputedStyle(el).backgroundColor, current: el.getAttribute("aria-current") } : null;
      };
      return { general: read("settings-section-nav-general"), index: read("settings-index-open") };
    });
    await check("Settings nav classes while the index is open", { navClasses: JSON.stringify(navClasses) });
    await neutralPointer();
    await shot("05-settings-index");
    await page.getByTestId("settings-index-row-voice").click();
    await page.getByTestId("settings-index").waitFor({ state: "detached", timeout: 15_000 });
    await check("Settings index filters to Voice and its row navigates away from the index", {});
    await page.getByText("Back to workspace").click();
    await page.getByTestId("sidebar-destination-studio").waitFor({ timeout: 30_000 });
    await check("Sidebar shows labeled destination rows", {
      destinations: await page.getByTestId("sidebar-destinations").innerText(),
    });
    await neutralPointer();
    await shot("06-sidebar-destinations");
    // Keyboard-focus the primary new-task control so the focus ring is a judged state, not an
    // assumption. One Tab sets keyboard modality, then focus the control directly (its tooltip only
    // opens when disabled, so the frame stays clean).
    await page.keyboard.press("Tab");
    await page.getByTestId("task-new-button").focus();
    await page.waitForTimeout(300);
    await neutralPointer();
    await shot("07-focus");
  },
});
