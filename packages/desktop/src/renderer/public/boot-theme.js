// Pre-paint boot theme (packages/ui/src/lib/bootTheme.ts): apply the stored theme
// snapshot before the bundle loads so the first frame never flashes the default theme.
try {
  var root = document.documentElement;
  var savedTheme = localStorage.getItem("orvlet-theme") || "system";
  var preferDim = localStorage.getItem("orvlet-prefer-dim-for-system-dark") === "true";
  var osDark = !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  var expectedAppearance =
    savedTheme === "system"
      ? osDark
        ? preferDim
          ? "dim"
          : "dark"
        : "light"
      : savedTheme === "dim" || savedTheme === "orvlet-dim"
        ? "dim"
        : savedTheme === "dark" || savedTheme === "orvlet-dark"
          ? "dark"
          : "light";
  var expectedThemeClass = "theme-orvlet-" + expectedAppearance;
  var record = JSON.parse(localStorage.getItem("orvlet-boot-theme") || "null");
  if (record && (!record.themeClass || record.themeClass === expectedThemeClass)) {
    root.classList.toggle("dark", !!record.dark);
    root.classList.toggle("theme-orvlet-dim", record.themeClass === "theme-orvlet-dim");
    root.classList.toggle("theme-orvlet-dark", record.themeClass === "theme-orvlet-dark");
    root.classList.toggle("theme-orvlet-light", record.themeClass === "theme-orvlet-light");
    var colorNames = [];
    var codeNames = [];
    for (var name in record.variables || {}) {
      root.style.setProperty(name, record.variables[name]);
      if (name === "--font-sans" || name === "--font-mono" || name === "--theme-stage-backdrop") continue;
      if (name.indexOf("--code-") === 0) codeNames.push(name);
      else colorNames.push(name);
    }
    if (colorNames.length) root.setAttribute("data-color-theme-vars", colorNames.join(","));
    if (codeNames.length) root.setAttribute("data-code-theme-vars", codeNames.join(","));
    for (var attr in record.attributes || {}) root.setAttribute(attr, record.attributes[attr]);
    if (!record.attributes || !record.attributes["data-theme-appearance"]) {
      var appearance =
        record.themeClass === "theme-orvlet-dim"
          ? "dim"
          : record.themeClass === "theme-orvlet-dark" || record.dark
            ? "dark"
            : "light";
      root.setAttribute("data-theme-appearance", appearance);
    }
  } else {
    root.classList.toggle("dark", expectedAppearance !== "light");
    root.classList.toggle("theme-orvlet-dim", expectedAppearance === "dim");
    root.classList.toggle("theme-orvlet-dark", expectedAppearance === "dark");
    root.classList.toggle("theme-orvlet-light", expectedAppearance === "light");
    root.setAttribute("data-theme-appearance", expectedAppearance);
  }
} catch (_ignored) {}
