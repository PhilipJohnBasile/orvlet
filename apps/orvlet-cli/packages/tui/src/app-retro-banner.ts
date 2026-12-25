// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// The splash banner model (specs/tui-retro-look.md, "Elements"): a pure function of the resolved
// look, its chrome colours and the available size. Original art. No timers, no IO.
import type { ResolvedTuiLook, TuiColor, TuiLookChrome } from "./theme/index.js";

export interface TuiBannerSegment {
  text: string;
  fg?: TuiColor;
}
export type TuiBannerLine = readonly TuiBannerSegment[];
export type TuiBannerVariant = "full" | "compact" | "none";

/** The ORVLET block logo (the TUI's existing mark). */
export const ORVLET_BLOCK_LOGO = [
  " ██████╗ ██████╗ ██╗   ██╗██╗     ███████╗████████╗",
  "██╔═══██╗██╔══██╗██║   ██║██║     ██╔════╝╚══██╔══╝",
  "██║   ██║██████╔╝██║   ██║██║     █████╗     ██║   ",
  "██║   ██║██╔══██╗╚██╗ ██╔╝██║     ██╔══╝     ██║   ",
  "╚██████╔╝██║  ██║ ╚████╔╝ ███████╗███████╗   ██║   ",
  " ╚═════╝ ╚═╝  ╚═╝  ╚═══╝  ╚══════╝╚══════╝   ╚═╝   ",
] as const;

/** An ASCII-only ORVLET for the plain look. */
export const ORVLET_ASCII_LOGO = [
  " ###   ####   #   #  #      #####  #####",
  "#   #  #   #  #   #  #      #        #  ",
  "#   #  ####   #   #  #      ####     #  ",
  "#   #  #  #    # #   #      #        #  ",
  " ###   #   #    #    #####  #####    #  ",
] as const;

export const RETRO_BANNER_TITLE = "WELCOME TO ORVLET";
export const RETRO_BANNER_TAGLINE = "LOCAL-FIRST AI WORKBENCH";
const BLOCK_RULE = ["░", "▒", "▓", "█", "▓", "▒", "░"] as const;

const LOGO_WIDTH = Math.max(...ORVLET_BLOCK_LOGO.map((line) => [...line].length));
const ASCII_WIDTH = Math.max(...ORVLET_ASCII_LOGO.map((line) => line.length));
/** Frame (2) + inner padding (2) + shadow (1). */
export const RETRO_FULL_BANNER_WIDTH = LOGO_WIDTH + 5;
/** Frame + logo + shadow row + rule row. */
export const RETRO_FULL_BANNER_HEIGHT = ORVLET_BLOCK_LOGO.length + 4;
export const PLAIN_FULL_BANNER_WIDTH = ASCII_WIDTH + 4;
export const PLAIN_FULL_BANNER_HEIGHT = ORVLET_ASCII_LOGO.length + 2;
export const COMPACT_BANNER_MIN_WIDTH = 20;
/** Rows the full banner leaves for the rest of the startup screen and composer. */
const FULL_BANNER_SPARE_ROWS = 8;

export function tuiBannerVariant(input: {
  look: ResolvedTuiLook;
  width?: number;
  height?: number;
}): TuiBannerVariant {
  const width = input.width ?? Number.POSITIVE_INFINITY;
  const height = input.height ?? Number.POSITIVE_INFINITY;
  const full = input.look.ascii
    ? { width: PLAIN_FULL_BANNER_WIDTH, height: PLAIN_FULL_BANNER_HEIGHT }
    : { width: RETRO_FULL_BANNER_WIDTH, height: RETRO_FULL_BANNER_HEIGHT };
  if (width >= full.width && height >= full.height + FULL_BANNER_SPARE_ROWS) return "full";
  return width >= COMPACT_BANNER_MIN_WIDTH ? "compact" : "none";
}

/** Darkens a `#rrggbb` colour for the CRT scanline tint; other colours are returned unchanged. */
export function scanlineTint(color: TuiColor, amount = 0.22): TuiColor {
  if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) return color;
  const channels = [1, 3, 5].map((offset) => Math.round(Number.parseInt(color.slice(offset, offset + 2), 16) * (1 - amount)));
  return `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

function centeredBorder(fill: string, innerWidth: number, label: string, labelColor: TuiColor, frameColor: TuiColor, left: string, right: string): TuiBannerSegment[] {
  const decorated = ` ${label} `;
  const remaining = Math.max(0, innerWidth - decorated.length - 2);
  const before = Math.floor(remaining / 2);
  const after = remaining - before;
  return [
    { text: `${left}${fill.repeat(before)}╡`, fg: frameColor },
    { text: decorated, fg: labelColor },
    { text: `╞${fill.repeat(after)}${right}`, fg: frameColor },
  ];
}

/** The banner as coloured lines, or no lines when it does not fit. */
export function buildTuiBanner(input: {
  look: ResolvedTuiLook;
  chrome: TuiLookChrome;
  width?: number;
  height?: number;
}): TuiBannerLine[] {
  const variant = tuiBannerVariant(input);
  if (variant === "none") return [];
  return input.look.ascii ? plainBanner(variant, input.chrome) : retroBanner(variant, input.look, input.chrome);
}

function retroBanner(variant: TuiBannerVariant, look: ResolvedTuiLook, chrome: TuiLookChrome): TuiBannerLine[] {
  const frame = chrome.bannerFrame;
  if (variant === "compact") {
    const inner = " ░▒▓ ORVLET ▓▒░ ";
    return [
      [{ text: `╔${"═".repeat(inner.length)}╗`, fg: frame }],
      [{ text: "║", fg: frame }, { text: inner, fg: chrome.bannerRows[0] }, { text: "║", fg: frame }],
      [{ text: `╚${"═".repeat(inner.length)}╝`, fg: frame }],
    ];
  }
  const innerWidth = LOGO_WIDTH + 2;
  const lines: TuiBannerLine[] = [
    [...centeredBorder("═", innerWidth, RETRO_BANNER_TITLE, chrome.bannerTagline, frame, "╔", "╗"), { text: " " }],
  ];
  ORVLET_BLOCK_LOGO.forEach((row, index) => {
    const base = chrome.bannerRows[index % chrome.bannerRows.length] ?? frame;
    // CRT scanlines: every second row a little darker (truecolor only).
    const fg = look.scanlines && index % 2 === 1 ? scanlineTint(base) : base;
    lines.push([
      { text: "║ ", fg: frame },
      { text: row.padEnd(LOGO_WIDTH), fg },
      { text: " ║", fg: frame },
      { text: "░", fg: chrome.bannerShadow },
    ]);
  });
  lines.push([
    ...centeredBorder("═", innerWidth, RETRO_BANNER_TAGLINE, chrome.bannerTagline, frame, "╚", "╝"),
    { text: "░", fg: chrome.bannerShadow },
  ]);
  lines.push([{ text: ` ${"░".repeat(innerWidth + 2)}`, fg: chrome.bannerShadow }]);
  const ruleWidth = innerWidth + 3;
  const rule = BLOCK_RULE.map((glyph, index) => ({ text: glyph, fg: chrome.bannerRule[index] ?? frame }));
  const ruleLength = BLOCK_RULE.length;
  const pad = Math.max(0, Math.floor((ruleWidth - ruleLength) / 2));
  lines.push([{ text: " ".repeat(pad) }, ...rule, { text: " ".repeat(Math.max(0, ruleWidth - pad - ruleLength)) }]);
  return lines;
}

function plainBanner(variant: TuiBannerVariant, chrome: TuiLookChrome): TuiBannerLine[] {
  const fg = chrome.bannerFrame;
  if (variant === "compact") return [[{ text: "[ ORVLET ]", fg }]];
  const border = `+${"-".repeat(ASCII_WIDTH + 2)}+`;
  return [
    [{ text: border, fg }],
    ...ORVLET_ASCII_LOGO.map((row) => [{ text: `| ${row.padEnd(ASCII_WIDTH)} |`, fg }]),
    [{ text: border, fg }],
  ];
}

/** The banner's plain text (snapshots and tests). */
export function tuiBannerText(lines: readonly TuiBannerLine[]): string {
  return lines.map((line) => line.map((segment) => segment.text).join("")).join("\n");
}
