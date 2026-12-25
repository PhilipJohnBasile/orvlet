// Shared helpers for the thinkrail shell real-app checks.
// Per-row checks for thinkrail-shell-real-app.mjs. Each takes the shared context.
import { sendFailureBanner } from "./task-send-banner.mjs";
export async function openAppearance(page) {
  const visible = await page.getByRole("link", { name: "Appearance" }).count().catch(() => 0);
  if (!visible && !(await page.getByRole("button", { name: "Appearance" }).count())) await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Appearance", exact: true }).first().click().catch(() => page.getByText("Appearance", { exact: true }).first().click());
  await page.getByTestId("layout-presets").waitFor();
}
export async function backToWorkspace(page) {
  await page.getByRole("button", { name: /back to workspace/i }).first().click();
  await page.getByTestId("v4-composer-input").waitFor();
}
export async function pickSelect(page, trigger, optionName) {
  await trigger.click();
  await page.getByRole("option", { name: optionName, exact: true }).click();
}
export const rect = (page, selector) =>
  page.evaluate((sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) }; }, selector);

export const railState = (page, edge) =>
  page.evaluate((e) => {
    const rail = document.querySelector(`[data-edge-rail="${e}"]`);
    if (!rail) return null;
    return [...rail.querySelectorAll("[data-rail-cluster]")].map((cluster) => ({
      region: cluster.getAttribute("data-rail-cluster"),
      items: [...cluster.querySelectorAll("[data-rail-item]")].map((b) => ({ id: b.getAttribute("data-rail-item"), label: b.getAttribute("aria-label"), pressed: b.getAttribute("aria-pressed") === "true" })),
    }));
  }, edge);

export const groupCount = (page) => page.evaluate(() => document.querySelectorAll("[data-side-pane-group-bar]").length);

export async function sidePaneTabs(page) {
  return page.evaluate(() => [...document.querySelectorAll('[data-workspace-side-frame="true"] [role="tab"]')].map((t) => ({ id: t.id, label: t.textContent?.trim() ?? "", group: t.closest("[data-side-pane-group-bar]")?.getAttribute("data-side-pane-group-bar") ?? "single" })));
}
export async function addTool(page, name) {
  await page.locator("[data-side-pane-add-trigger]").first().click();
  await page.getByRole("menuitem", { name: new RegExp(name) }).first().click();
  await page.waitForTimeout(700);
}
export async function sendTask(page, text) {
  const input = page.getByTestId("v4-composer-input");
  await input.fill(text);
  await input.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  const outcome = await Promise.race([
    page.getByText("Done.", { exact: true }).first().waitFor({ timeout: 90_000 }).then(() => "ok"),
    page.getByText(sendFailureBanner).first().waitFor({ timeout: 90_000 }).then(async () => {
      await page.getByRole("button", { name: "Show details" }).click().catch(() => {});
      return `failed: ${(await page.locator("body").innerText()).slice(0, 1500)}`;
    }),
  ]);
  if (outcome !== "ok") throw new Error(outcome);
}

export const tabOrder = (page, group) =>
  page.evaluate((g) => [...document.querySelectorAll(`[data-workspace-side-frame="true"] [role="tab"]`)].filter((t) => (t.closest("[data-side-pane-group-bar]")?.getAttribute("data-side-pane-group-bar") ?? "single") === g).map((t) => t.textContent?.trim()), group);
export const focusedTabLabel = (page) => page.evaluate(() => (document.activeElement?.getAttribute("role") === "tab" ? document.activeElement.textContent?.trim() : `not a tab: ${document.activeElement?.tagName}`));

export const previewTabs = (page) =>
  page.evaluate(() => [...document.querySelectorAll('[data-workspace-side-frame="true"] [role="tab"]')].map((t) => ({ label: t.textContent?.trim(), preview: t.hasAttribute("data-side-pane-tab-preview"), italic: getComputedStyle(t).fontStyle === "italic", active: t.getAttribute("data-state") === "active" })));

export function parseColor(value) {
  const m = /rgba?\(([^)]+)\)/u.exec(value);
  if (m) { const [r, g, b, a = 1] = m[1].split(/[ ,/]+/u).filter(Boolean).map(Number); return { r, g, b, a }; }
  const h = /^#([0-9a-f]{6})([0-9a-f]{2})?$/iu.exec(value.trim());
  if (h) return { r: parseInt(h[1].slice(0, 2), 16), g: parseInt(h[1].slice(2, 4), 16), b: parseInt(h[1].slice(4, 6), 16), a: h[2] ? parseInt(h[2], 16) / 255 : 1 };
  const h3 = /^#([0-9a-f]{3})$/iu.exec(value.trim());
  if (h3) return { r: parseInt(h3[1][0] + h3[1][0], 16), g: parseInt(h3[1][1] + h3[1][1], 16), b: parseInt(h3[1][2] + h3[1][2], 16), a: 1 };
  return null;
}
export const lin = (c) => { const x = c / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
export const lum = ({ r, g, b }) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
export const over = (top, base) => ({ r: top.r * top.a + base.r * (1 - top.a), g: top.g * top.a + base.g * (1 - top.a), b: top.b * top.a + base.b * (1 - top.a), a: 1 });
export const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

export const stripSegment = (page, id) =>
  page.evaluate((segment) => {
    const node = document.querySelector(`[data-location-segment="${segment}"]`);
    if (!node) return null;
    return { text: node.textContent?.replace(/\s+/g, " ").trim(), steps: [...node.querySelectorAll("[data-location-step]")].map((b) => b.getAttribute("data-location-step")) };
  }, id);
// A backgrounded Electron window renders only when asked to, so each poll takes a tiny screenshot first.
export const waitSegment = async (page, id, test, label) => {
  const end = Date.now() + 40_000;
  while (Date.now() < end) {
    await page.screenshot({ clip: { x: 0, y: 0, width: 2, height: 2 }, timeout: 5_000 }).catch(() => {});
    const segment = await stripSegment(page, id);
    if (segment) {
      const text = segment.text.replace(new RegExp(`^${"" }`), "");
      const steps = segment.steps;
      if (new Function("text", "steps", `return ${test}`)(text, steps)) return;
    }
    await page.waitForTimeout(300);
  }
  throw new Error(`${label}: ${JSON.stringify(await stripSegment(page, id))}`);
};

export const openTaskTabLabels = (page) =>
  page.evaluate(() => [...document.querySelectorAll('[data-testid*="open-task-tab"], [data-open-task-tab]')].map((n) => n.textContent?.trim()));

