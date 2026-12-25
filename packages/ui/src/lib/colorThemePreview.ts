import {
  SYNTAX_THEME_TOKEN_NAMES,
  codeThemeCssVariables,
  resolveThemeTokens,
  themeCssVariables,
} from "@orvlet/shared/color-themes";
import { currentThemeAppearance } from "@/lib/colorThemes.js";
import { hasDrawnStageBackdrop, resolveThemeStageBackdropUrl, type NamedColorThemeId } from "@/lib/themeBackdrops.js";

/** Projects a palette in the CSS cascade. The committed inline values and boot snapshot stay intact. */
export function previewColorTheme(root: HTMLElement, id: NamedColorThemeId): () => void {
  const doc = root.ownerDocument;
  const style = doc.createElement("style");
  style.dataset.colorThemePreview = id;
  doc.head.append(style);
  const sheet = style.sheet;
  if (!sheet) return () => style.remove();
  const rule = sheet.cssRules[sheet.insertRule(":root {}", 0)] as CSSStyleRule;
  const syntax = new Set<string>(SYNTAX_THEME_TOKEN_NAMES.map((key) => `--color-${key}`));

  const paint = () => {
    const appearance = currentThemeAppearance(root);
    const accentActive = root.hasAttribute("data-accent");
    const increasedContrast = root.getAttribute("data-contrast") === "more";
    const resolvedTokens = resolveThemeTokens(id, undefined, appearance);
    const variables = themeCssVariables(resolvedTokens, {
      accentActive, increasedContrast,
    });
    if (root.getAttribute("data-code-theme-independent") !== "true") {
      Object.assign(variables, codeThemeCssVariables(resolvedTokens, appearance, { independent: false }));
    }

    // A sparse palette such as Default uses the appearance class's own fallback colors.
    // Resolve only keys that the committed inline palette would otherwise leak into the preview.
    rule.style.cssText = "";
    const missing = (root.getAttribute("data-color-theme-vars") ?? "").split(",")
      .filter((key) => key.startsWith("--color-") && !Object.hasOwn(variables, key) && !syntax.has(key));
    if (missing.length > 0) {
      const probe = doc.createElement("div");
      probe.hidden = true;
      probe.className = `theme-orvlet-${appearance}`;
      for (const [key, value] of Object.entries(variables)) probe.style.setProperty(key, value);
      doc.body.append(probe);
      const computed = doc.defaultView?.getComputedStyle(probe);
      for (const key of missing) {
        const value = computed?.getPropertyValue(key).trim();
        if (value) variables[key] = value;
      }
      probe.remove();
    }
    for (const key of syntax) {
      if (!Object.hasOwn(variables, key)) variables[key] = "initial";
    }
    // Preview the stage as it will be painted: Clean draws no backdrop (a flat canvas), other named themes their SVG.
    if (hasDrawnStageBackdrop(id)) {
      const backdrop = resolveThemeStageBackdropUrl(id, appearance);
      variables["--theme-stage-backdrop"] = `url("${backdrop.replaceAll('"', "%22")}")`;
    } else {
      variables["--theme-stage-backdrop"] = "none";
    }
    for (const [key, value] of Object.entries(variables)) rule.style.setProperty(key, value, "important");
  };

  paint();
  const observer = new MutationObserver(paint);
  observer.observe(root, {
    attributes: true,
    attributeFilter: ["class", "data-theme-appearance", "data-accent", "data-contrast", "data-color-theme-vars"],
  });
  return () => {
    observer.disconnect();
    style.remove();
  };
}
