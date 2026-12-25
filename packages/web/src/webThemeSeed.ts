type WebThemeSeed = "light" | "dim" | "dark" | "orvlet-light" | "orvlet-dim" | "orvlet-dark" | "system";

export const WEB_DEFAULT_THEME: WebThemeSeed = "orvlet-dark";

function isWebThemeSeed(value: unknown): value is WebThemeSeed {
  return (
    value === "light" ||
    value === "dim" ||
    value === "dark" ||
    value === "orvlet-light" ||
    value === "orvlet-dim" ||
    value === "orvlet-dark" ||
    value === "system"
  );
}

function normalizeWebThemeSeed(theme: WebThemeSeed): WebThemeSeed {
  if (theme === "dark") return "orvlet-dark";
  if (theme === "dim") return "orvlet-dim";
  if (theme === "light") return "orvlet-light";
  return theme;
}

export function resolveWebInitialTheme({
  storedTheme,
  defaultTheme = WEB_DEFAULT_THEME,
}: {
  storedTheme?: string | null;
  defaultTheme?: WebThemeSeed;
}): WebThemeSeed {
  if (isWebThemeSeed(storedTheme)) {
    return normalizeWebThemeSeed(storedTheme);
  }

  return normalizeWebThemeSeed(defaultTheme);
}
