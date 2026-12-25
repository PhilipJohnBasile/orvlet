// Opens the MCP servers settings from a real-app fixture. Settings no longer has an "MCP Servers" navigation button (MCP
// servers are a contextual surface, specs/feature-discoverability.md); the labeled command palette entry "MCP Servers"
// opens them. The palette is opened the way the app labels it: the sidebar's "Command palette" row (after leaving the
// file-tree sidebar if it is showing), with the keyboard shortcut (Cmd+Shift+P) only as a fallback.
export async function openMcpServers(page) {
  // The palette placeholder was "Search actions, tasks, or files"; it is now "Search the workbench".
  const search = page.getByPlaceholder(/^(Search actions, tasks, or files|Search the workbench|Search actions)$/u).first();
  if (!(await search.isVisible().catch(() => false))) {
    const back = page.getByText("Back to tasks", { exact: true }).first();
    if (await back.isVisible().catch(() => false)) await back.click({ timeout: 15_000 });
    const row = page.getByText("Command palette", { exact: true }).first();
    if (await row.isVisible().catch(() => false)) await row.click({ timeout: 15_000 });
    else await page.keyboard.press("Meta+Shift+p");
  }
  await search.waitFor({ timeout: 15_000 });
  await search.fill("MCP Servers");
  await page.getByRole("option").filter({ hasText: "MCP Servers" }).first().click({ timeout: 15_000 });
}
