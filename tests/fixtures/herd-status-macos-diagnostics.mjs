export async function collectRendererDiagnostics(page) {
  const dom = await page.evaluate(() => {
    const clip = (value, limit = 500) => String(value ?? "").slice(0, limit);
    const tabs = [...document.querySelectorAll('[data-side-pane-tab-id][role="tab"]')]
      .slice(0, 12)
      .map((tab) => ({
        state: tab.getAttribute("data-state"),
        text: clip(tab.textContent, 300),
        html: clip(tab.outerHTML, 1_200),
      }));
    const badges = [...document.querySelectorAll('[data-testid="side-pane-tab-agent-status"]')]
      .slice(0, 12)
      .map((badge) => ({
        text: clip(badge.textContent, 80),
        title: clip(badge.getAttribute("title"), 120),
        tabState: badge.closest('[role="tab"]')?.getAttribute("data-state") ?? null,
        visible: Boolean(badge.getClientRects().length),
      }));
    return {
      tabs,
      badges,
      publicE2EBridges: ["__testActions", "__orvletTabStoreE2E", "__orvletSessionStoreE2E"].filter(
        (key) => key in window,
      ),
    };
  });
  let tabAccessibility = null;
  try {
    const tablist = page.locator('[data-side-pane-tabs-content] [role="tablist"]').first();
    tabAccessibility = (await tablist.ariaSnapshot()).slice(0, 4_000);
  } catch (error) {
    tabAccessibility = `unavailable: ${String(error?.message ?? error).slice(0, 300)}`;
  }
  return { dom, tabAccessibility };
}
