// Side pane split from a real-app fixture (specs/clean-pro-ui.md, 4a follow-up and phase 5 round 2). The split icons are no
// longer in the tab strip; they live in the labeled "More pane actions" menu. This clicks an icon if a build still shows one
// and otherwise opens that menu, so a fixture works with either. `scope` is a Page or a Locator that contains the pane.
export async function clickSidePaneSplit(scope, direction) {
  const page = typeof scope.page === "function" ? scope.page() : scope;
  const icon = scope.getByTestId(`side-pane-split-${direction}`).filter({ visible: true }).first();
  if ((await icon.count()) > 0) {
    await icon.click();
    return "icon";
  }
  await scope.getByTestId("side-pane-more-actions").filter({ visible: true }).first().click();
  await page.getByTestId(`side-pane-menu-split-${direction}`).click();
  return "menu";
}
