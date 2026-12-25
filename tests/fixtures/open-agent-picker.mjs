// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// The first mode change can remount the composer while Options is opening.
// Recover only the menu navigation. A selection or submission must never be retried.
export async function openAgentPicker(page) {
  const visible = (id) => page.getByTestId(id).filter({ visible: true }).first();
  const trigger = visible("v4-composer-external-agent-trigger");
  const options = visible("v4-composer-options");
  const menuItem = visible("v4-composer-external-agent-item-orvlet");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await menuItem.isVisible()) return;
    try {
      if (!await trigger.isVisible() && await options.getAttribute("aria-expanded", { timeout: 3000 }) !== "true") {
        await options.click({ timeout: 3000 });
      }
      await trigger.click({ timeout: 3000 });
      await menuItem.waitFor({ timeout: 3000 });
      return;
    } catch (error) {
      if (page.isClosed() || error.name !== "TimeoutError" || attempt === 2) throw error;
    }
  }
}
