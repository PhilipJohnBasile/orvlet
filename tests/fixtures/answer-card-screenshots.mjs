// Phone- and desktop-width, light and dark screenshots of answer cards in the running desktop app
// (specs/answer-tools.md, "Qualification"). Phone width is viewport emulation at 390 px, because the
// desktop window's own minimum is 480 px; desktop width is a 1,280 x 900 viewport. Each shot also
// records whether the card scrolls horizontally, so a reviewer can see layout breaks at a glance.
import { join } from "node:path";
import { waitFor } from "./desktop-acceptance-helpers.mjs";

export const ANSWER_CARD_WIDTHS = [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1280, height: 900 },
];

async function setTheme(app, page, theme) {
  await app.evaluate(({ nativeTheme }, source) => {
    nativeTheme.themeSource = source;
  }, theme);
  await page.emulateMedia({ colorScheme: theme });
  await waitFor(
    () => page.evaluate((dark) => document.documentElement.classList.contains("dark") === dark, theme === "dark"),
    `${theme} theme`,
  );
  await page.waitForTimeout(400);
}

/**
 * Screenshots `target` (a locator) at every width in light and dark. Returns one entry per file:
 * {file, width, theme, cardWidth, horizontalOverflow}. The theme and viewport are restored to light
 * at desktop width afterwards.
 */
export async function captureAnswerCardShots({ app, page, target, output, prefix }) {
  const shots = [];
  for (const theme of ["light", "dark"]) {
    await setTheme(app, page, theme);
    for (const size of ANSWER_CARD_WIDTHS) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.waitForTimeout(300);
      await target.scrollIntoViewIfNeeded();
      const measure = await target.evaluate((element) => ({
        cardWidth: Math.round(element.getBoundingClientRect().width),
        horizontalOverflow: Math.max(0, element.scrollWidth - element.clientWidth),
        pageOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
        // Descendants that stick out of the card, so an overflow names its cause.
        outside: [...element.querySelectorAll("*")]
          .filter((child) => child.getBoundingClientRect().right > element.getBoundingClientRect().right + 1)
          .slice(0, 5)
          .map((child) => `${child.tagName.toLowerCase()}${child.getAttribute("data-slot") ? `[${child.getAttribute("data-slot")}]` : ""} ${Math.round(child.getBoundingClientRect().width)}px`),
      }));
      const file = `${prefix}-${size.name}-${theme}.png`;
      await target.screenshot({ path: join(output, file) });
      shots.push({ file, width: size.width, theme, ...measure });
    }
  }
  await setTheme(app, page, "light");
  await page.setViewportSize({ width: 1280, height: 900 });
  return shots;
}
