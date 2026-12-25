// Built-in color themes (specs/themes.md). Except `default` (the DESIGN.md palette in styles.css,
// sets nothing), every built-in sets the full token map in all three appearances and passes the
// contrast check (packages/shared/test/colorThemesContrast.test.ts, packages/ui/test/colorThemes.test.ts).
// Original palettes, curated for coherence across chrome, content, the derived editor palette and the terminal.
import type { ThemeTokens } from "./color-themes-tokens.js";
import { resolveCalibratedSyntaxTokens, type SyntaxPaletteSeed } from "./color-themes-syntax.js";

type Rgb = readonly [number, number, number];

interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface FullThemeSeed {
  dark: boolean;
  /** True for the mid-low luminance Dim appearance (specs/themes.md). */
  dim?: boolean;
  ink: Rgb;
  brandRgb: Rgb;
  background: string;
  backgroundAlt: string;
  backgroundWinAlt: string;
  header: string;
  /** Structural panel chrome surface; defaults strictly between `sidebar` and `background`. */
  panel?: string;
  sidebar: string;
  card: string;
  /** Editable field surface; defaults to `card` in Light and recessed between `sidebar` and `background` in Dim/Dark. */
  input?: string;
  /** Focused form input surface; defaults to `input`. */
  inputFocused?: string;
  /** Floating dialog/popover surface; defaults to `card`. */
  popover?: string;
  /** Dropdown/menu surface; defaults to `popover ?? card`. */
  menu?: string;
  foreground: string;
  foregroundSubtle: string;
  /** Tertiary text; defaults to high-contrast alpha ink when a theme does not name it. */
  foregroundSubtlest?: string;
  foregroundInverse: string;
  brand: string;
  iconBlue: string;
  accent: string;
  primary: string;
  primaryForeground: string;
  secondary: string;
  ring: string;
  success: string;
  successForeground: string;
  warning: string;
  warningForeground: string;
  destructive: string;
  destructiveForeground: string;
  idleTask: string;
  idleTaskSurface: string;
  confirmationSurface: string;
  confirmationForeground: string;
  findHighlight: string;
  findHighlightActive: string;
  terminalBg: string;
  terminalFg: string;
  terminalCursor: string;
  /** black, red, green, yellow, blue, magenta, cyan, white, then the eight brights. */
  ansi: readonly string[];
  border?: string;
  borderHover?: string;
  /** Card border; defaults to `border`. */
  cardBorder?: string;
  /** Popover/menu border; default: stronger ink tint in Dim, else the theme border. */
  popoverBorder?: string;
  /** Form-field border; default: auto-solved ink alpha clearing >= 3.25:1 on sidebar/surface/bg/card. */
  inputBorder?: string;
  /** Form-field hover border; default: ~+0.12 alpha above inputBorder. */
  inputBorderHover?: string;
  /** Optional diff-added token when distinct from success (e.g. preserving anchored diff-added while darkening badge text). */
  diffAdded?: string;
  /** Hover fill; default: 10% ink (9% dark, 11% dim). Clean sets a quieter hover so selection reads louder. */
  hover?: string;
  /** Row selection tint; default: brand-tinted overlay strictly stronger than hover while keeping subtle text >= 4.5:1. */
  selected?: string;
  /** Menu hover/selected fill; default: the theme accent. */
  menuHover?: string;
  /** Selected card fill; default: the theme accent. Clean uses neutral raised card. */
  cardSelected?: string;
  /** Tooltip background; default: the theme header. */
  tooltip?: string;
  /** Tooltip foreground; default: the theme foreground. */
  tooltipForeground?: string;
  /** Tooltip shortcut badge fill; default: the theme accent. */
  tooltipTag?: string;
  /** Tooltip shortcut badge text; default: foregroundSubtle. */
  tooltipTagForeground?: string;
  /** Optional explicit syntax palette overrides; omitted slots derive harmoniously from ANSI/semantic roles and are WCAG AA calibrated. */
  syntax?: Partial<SyntaxPaletteSeed>;
  /** Minimum contrast floor for calibrated syntax tokens against background and card (default 4.6:1 AA; 7.1:1 AAA for High Contrast). */
  minSyntaxContrast?: number;
}

function parseHexOrRgb(raw: string): RgbaColor | null {
  const s = raw.trim();
  if (s.startsWith("#")) {
    let hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) hex = [...hex].map((c) => c + c).join("");
    if (hex.length !== 6 && hex.length !== 8) return null;
    return {
      r: Number.parseInt(hex.slice(0, 2), 16),
      g: Number.parseInt(hex.slice(2, 4), 16),
      b: Number.parseInt(hex.slice(4, 6), 16),
      a: hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1,
    };
  }
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/iu.exec(s);
  if (!m) return null;
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: m[4] === undefined ? 1 : Number(m[4]),
  };
}

function overColor(top: RgbaColor, bottom: RgbaColor): RgbaColor {
  const a = top.a + bottom.a * (1 - top.a);
  if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
    g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
    b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
    a,
  };
}

function relLuminance(c: RgbaColor): number {
  const ch = (v: number) => {
    const x = Math.min(255, Math.max(0, v)) / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
}

function cr(fg: RgbaColor, bg: RgbaColor): number {
  const f = overColor(fg, bg);
  const l1 = relLuminance(f);
  const l2 = relLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function toHex(r: number, g: number, b: number): string {
  const h = (v: number) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

function mixHex(aRaw: string, bRaw: string, t: number): string {
  const a = parseHexOrRgb(aRaw);
  const b = parseHexOrRgb(bRaw);
  if (!a || !b) return bRaw;
  return toHex(a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t);
}

function solveInputBorderAlpha(seed: FullThemeSeed, surfaces: readonly RgbaColor[]): number {
  const start = seed.dim ? 0.48 : seed.dark ? 0.44 : 0.56;
  const inkRgba = (alpha: number): RgbaColor => ({ r: seed.ink[0], g: seed.ink[1], b: seed.ink[2], a: alpha });
  for (let alpha = start; alpha <= 0.88; alpha = Math.round((alpha + 0.02) * 100) / 100) {
    if (surfaces.every((surface) => cr(inkRgba(alpha), surface) >= 3.25)) {
      return alpha;
    }
  }
  return 0.88;
}

function solveSelectedOverlay(
  seed: FullThemeSeed,
  hoverColor: RgbaColor,
  bg: RgbaColor,
  sidebar: RgbaColor,
  panel: RgbaColor,
  subtle: RgbaColor,
): string {
  const hoverCrBg = cr(hoverColor, bg);
  const baseAlpha = Math.max(
    Math.round((hoverColor.a + 0.05) * 100) / 100,
    seed.dim ? 0.22 : seed.dark ? 0.18 : 0.15,
  );
  // Blend brand toward ink only as much as needed so selection beats hover in luminance contrast
  // while keeping foreground-subtle >= 4.5:1 on selected(sidebar) and selected(panel).
  for (const inkMix of [0, 0.25, 0.45, 0.65, 0.85, 1]) {
    const r = Math.round(seed.brandRgb[0] * (1 - inkMix) + seed.ink[0] * inkMix);
    const g = Math.round(seed.brandRgb[1] * (1 - inkMix) + seed.ink[1] * inkMix);
    const b = Math.round(seed.brandRgb[2] * (1 - inkMix) + seed.ink[2] * inkMix);
    for (let step = 0; step <= 6; step += 1) {
      const alpha = Math.round(Math.min(0.32, baseAlpha + step * 0.02) * 100) / 100;
      const candidate: RgbaColor = { r, g, b, a: alpha };
      const selectedOnSidebar = overColor(candidate, sidebar);
      const selectedOnPanel = overColor(candidate, panel);
      if (
        cr(candidate, bg) > hoverCrBg + 0.02 &&
        cr(subtle, selectedOnSidebar) >= 4.55 &&
        cr(subtle, selectedOnPanel) >= 4.55
      ) {
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
      }
    }
  }
  const fallbackAlpha = Math.round((hoverColor.a + 0.06) * 100) / 100;
  return `rgba(${seed.ink[0]}, ${seed.ink[1]}, ${seed.ink[2]}, ${fallbackAlpha})`;
}

function solveSwitchTrackChecked(seed: FullThemeSeed, bg: RgbaColor, card: RgbaColor): string {
  const white: RgbaColor = { r: 255, g: 255, b: 255, a: 1 };
  const primary = parseHexOrRgb(seed.primary);
  if (primary && cr(primary, white) >= 3.0 && cr(primary, bg) >= 3.0 && cr(primary, card) >= 3.0) {
    return seed.primary;
  }
  const base = primary ?? { r: seed.brandRgb[0], g: seed.brandRgb[1], b: seed.brandRgb[2], a: 1 };
  let best = toHex(base.r, base.g, base.b);
  let bestScore = -1;
  for (const target of [0, 255]) {
    for (let step = 0; step <= 20; step += 1) {
      const t = step / 20;
      const c: RgbaColor = {
        r: base.r + (target - base.r) * t,
        g: base.g + (target - base.g) * t,
        b: base.b + (target - base.b) * t,
        a: 1,
      };
      const score = Math.min(cr(c, white), cr(c, bg), cr(c, card));
      if (score > bestScore) {
        bestScore = score;
        best = toHex(c.r, c.g, c.b);
      }
    }
  }
  return best;
}

export function fullTheme(seed: FullThemeSeed): ThemeTokens {
  const ink = (alpha: number): string => `rgba(${seed.ink[0]}, ${seed.ink[1]}, ${seed.ink[2]}, ${alpha})`;
  const brandTint = (alpha: number): string =>
    `rgba(${seed.brandRgb[0]}, ${seed.brandRgb[1]}, ${seed.brandRgb[2]}, ${alpha})`;
  const base: RgbaColor = seed.dim
    ? { r: 38, g: 42, b: 50, a: 1 }
    : seed.dark
      ? { r: 0, g: 0, b: 0, a: 1 }
      : { r: 255, g: 255, b: 255, a: 1 };

  const panel = seed.panel ?? mixHex(seed.sidebar, seed.background, 0.5);
  const inputSurface = seed.input ?? (seed.dark ? mixHex(seed.sidebar, seed.background, 0.5) : seed.card);
  const popover = seed.popover ?? seed.card;
  const menu = seed.menu ?? popover;

  const bgSolid = overColor(parseHexOrRgb(seed.background) ?? base, base);
  const sbSolid = overColor(parseHexOrRgb(seed.sidebar) ?? bgSolid, base);
  const panelSolid = overColor(parseHexOrRgb(panel) ?? bgSolid, base);
  const cardSolid = overColor(parseHexOrRgb(seed.card) ?? bgSolid, base);
  const surfaceAlpha = seed.dim ? 0.05 : 0.04;
  const surfSolid = overColor({ r: seed.ink[0], g: seed.ink[1], b: seed.ink[2], a: surfaceAlpha }, bgSolid);

  const border = seed.border ?? ink(seed.dim ? 0.15 : 0.13);
  const borderHover = seed.borderHover ?? ink(seed.dim ? 0.3 : 0.24);
  const popoverBorder = seed.popoverBorder ?? (seed.dim ? ink(0.28) : border);

  let inputBorder = seed.inputBorder;
  let inputBorderHover = seed.inputBorderHover;
  if (!inputBorder) {
    const resolvedAlpha = solveInputBorderAlpha(seed, [bgSolid, cardSolid, sbSolid, surfSolid]);
    inputBorder = ink(resolvedAlpha);
    inputBorderHover ??= ink(Math.round(Math.min(0.9, resolvedAlpha + 0.12) * 100) / 100);
  } else {
    inputBorderHover ??= ink(seed.dim ? 0.64 : seed.dark ? 0.58 : 0.7);
  }

  const hover = seed.hover ?? ink(seed.dim ? 0.11 : seed.dark ? 0.09 : 0.1);
  const hoverRgba = parseHexOrRgb(hover) ?? { r: seed.ink[0], g: seed.ink[1], b: seed.ink[2], a: 0.1 };
  const subtleRgba = parseHexOrRgb(seed.foregroundSubtle) ?? {
    r: seed.ink[0],
    g: seed.ink[1],
    b: seed.ink[2],
    a: 0.8,
  };
  const selected =
    seed.selected ?? solveSelectedOverlay(seed, hoverRgba, bgSolid, sbSolid, panelSolid, subtleRgba);

  const [black, red, green, yellow, blue, magenta, cyan, white, brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite] =
    seed.ansi;
  const syntaxTokens = resolveCalibratedSyntaxTokens(
    {
      dark: seed.dark,
      foreground: seed.foreground,
      foregroundSubtle: seed.foregroundSubtle,
      brand: seed.brand,
      iconBlue: seed.iconBlue,
      success: seed.success,
      warning: seed.warning,
      destructive: seed.destructive,
      ansi: seed.ansi,
      syntax: seed.syntax,
      minSyntaxContrast: seed.minSyntaxContrast,
    },
    bgSolid,
    cardSolid,
  );
  return {
    brand: seed.brand,
    "icon-blue": seed.iconBlue,
    accent: seed.accent,
    background: seed.background,
    "background-alt": seed.backgroundAlt,
    "background-win-alt": seed.backgroundWinAlt,
    header: seed.header,
    panel,
    sidebar: seed.sidebar,
    surface: ink(surfaceAlpha),
    "surface-hover": ink(seed.dim ? 0.1 : seed.dark ? 0.08 : 0.07),
    card: seed.card,
    "card-selected": seed.cardSelected ?? seed.accent,
    popover,
    menu,
    "menu-hover": seed.menuHover ?? seed.accent,
    input: inputSurface,
    "input-focused": seed.inputFocused ?? inputSurface,
    foreground: seed.foreground,
    "foreground-subtle": seed.foregroundSubtle,
    "foreground-subtlest": seed.foregroundSubtlest ?? ink(seed.dim ? 0.76 : seed.dark ? 0.68 : 0.78),
    "foreground-inverse": seed.foregroundInverse,
    border,
    "border-hover": borderHover,
    "card-border": seed.cardBorder ?? border,
    "popover-border": popoverBorder,
    "input-border": inputBorder,
    "input-border-hover": inputBorderHover,
    "input-border-focused": seed.brand,
    success: seed.success,
    "success-foreground": seed.successForeground,
    warning: seed.warning,
    "warning-foreground": seed.warningForeground,
    destructive: seed.destructive,
    "destructive-foreground": seed.destructiveForeground,
    "idle-task": seed.idleTask,
    "idle-task-surface": seed.idleTaskSurface,
    "diff-added": seed.diffAdded ?? seed.success,
    "diff-added-foreground": seed.successForeground,
    "diff-removed": seed.destructive,
    "diff-removed-foreground": seed.destructiveForeground,
    "interaction-ask-surface": seed.accent,
    "interaction-ask-foreground": seed.foreground,
    "interaction-ask-fill": ink(seed.dim ? 0.14 : seed.dark ? 0.12 : 0.1),
    "interaction-confirmation-surface": seed.confirmationSurface,
    "interaction-confirmation-foreground": seed.confirmationForeground,
    "workflow-rule": ink(seed.dim ? 0.1 : 0.08),
    "workflow-trace": ink(0.32),
    "workflow-trace-strong": ink(0.57),
    toast: seed.card,
    tooltip: seed.tooltip ?? seed.header,
    "tooltip-foreground": seed.tooltipForeground ?? seed.foreground,
    "tooltip-tag": seed.tooltipTag ?? seed.accent,
    "tooltip-tag-foreground": seed.tooltipTagForeground ?? seed.foregroundSubtle,
    tag: seed.secondary,
    "find-highlight": seed.findHighlight,
    "find-highlight-active": seed.findHighlightActive,
    hover,
    selected,
    primary: seed.primary,
    "primary-foreground": seed.primaryForeground,
    secondary: seed.secondary,
    ring: seed.ring,
    "switch-track-checked": solveSwitchTrackChecked(seed, bgSolid, cardSolid),
    "terminal-bg": seed.terminalBg,
    "terminal-fg": seed.terminalFg,
    "terminal-cursor": seed.terminalCursor,
    "terminal-cursor-accent": seed.terminalBg,
    "terminal-selection": brandTint(0.28),
    "terminal-selection-inactive": brandTint(0.15),
    "terminal-black": black!,
    "terminal-red": red!,
    "terminal-green": green!,
    "terminal-yellow": yellow!,
    "terminal-blue": blue!,
    "terminal-magenta": magenta!,
    "terminal-cyan": cyan!,
    "terminal-white": white!,
    "terminal-bright-black": brightBlack!,
    "terminal-bright-red": brightRed!,
    "terminal-bright-green": brightGreen!,
    "terminal-bright-yellow": brightYellow!,
    "terminal-bright-blue": brightBlue!,
    "terminal-bright-magenta": brightMagenta!,
    "terminal-bright-cyan": brightCyan!,
    "terminal-bright-white": brightWhite!,
    ...syntaxTokens,
  };
}
