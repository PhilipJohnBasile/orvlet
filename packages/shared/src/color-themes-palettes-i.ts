// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Built-in theme palettes, part 9 (specs/themes.md): Solstice Teal, Obsidian Citrus, Neon Twilight, Studio Graphite.
// Curated developer palettes inspired by standout VS Code showcase color moods, with calibrated syntax tokens.
import { fullTheme } from "./color-themes-builder.js";

// Solstice Teal: Precision cream parchment, deep petrol-teal dark, and balanced cyan syntax.
export const solsticeTealLight = fullTheme({
  dark: false, ink: [42, 62, 68], brandRgb: [14, 107, 102],
  background: "#faf4e2", backgroundAlt: "rgba(238, 232, 213, 0.74)", backgroundWinAlt: "#f3ecd6",
  header: "#faf4e2", sidebar: "#ede5cc", card: "#fffdf5", popover: "#fffffa", menu: "#fffffa",
  foreground: "#22363c", foregroundSubtle: "#3e5359", foregroundSubtlest: "#475d63", foregroundInverse: "#fffdf5",
  brand: "#0e6b66", iconBlue: "#1d609e", accent: "#e0eee9", primary: "#1a6196", primaryForeground: "#fffdf5",
  secondary: "#ede5cc", ring: "#0b5e59",
  success: "#4d6b00", successForeground: "#ffffff", warning: "#8f5500", warningForeground: "#ffffff",
  destructive: "#b82b28", destructiveForeground: "#ffffff",
  idleTask: "#5954ab", idleTaskSurface: "#ecebfa", confirmationSurface: "#e6efd6", confirmationForeground: "#4d6b00",
  findHighlight: "#f7ecc0", findHighlightActive: "#d9a226",
  terminalBg: "#fdf8ea", terminalFg: "#22363c", terminalCursor: "#0e6b66",
  ansi: ["#3a4f56", "#b82b28", "#4d6b00", "#8f5500", "#1d609e", "#a32866", "#0e6b66", "#8b9694", "#5c7075", "#d4423f", "#648a04", "#b0720a", "#3078bd", "#bd3e7d", "#188a84", "#18282d"],
  tooltip: "#22363c", tooltipForeground: "#faf4e2", tooltipTag: "#344e56", tooltipTagForeground: "#d5e2e0",
  syntax: {
    keyword: "#4d6b00", string: "#0e6b66", stringSpecial: "#b82b28", value: "#0e6b66", constant: "#a34712",
    type: "#8f5500", function: "#1d609e", property: "#1d609e", parameter: "#324b52", tag: "#1d609e",
    comment: "#52686e", punctuation: "#445a60", meta: "#a34712",
  },
});

export const solsticeTealDark = fullTheme({
  dark: true, ink: [195, 214, 216], brandRgb: [42, 161, 152],
  background: "#04212a", backgroundAlt: "rgba(2, 24, 31, 0.78)", backgroundWinAlt: "#02181f",
  header: "#04212a", sidebar: "#02181f", card: "#0c2e39", popover: "#133a47", menu: "#133a47",
  foreground: "#d4e6e8", foregroundSubtle: "#9ab9be", foregroundSubtlest: "#87a8ae", foregroundInverse: "#02181f",
  brand: "#3bc4ba", iconBlue: "#52a8e8", accent: "#0d3e47", primary: "#3bc4ba", primaryForeground: "#021d1c",
  secondary: "#123844", ring: "#3bc4ba",
  success: "#9ec43b", successForeground: "#141d02", warning: "#e3b33d", warningForeground: "#201702",
  destructive: "#f57673", destructiveForeground: "#220606",
  idleTask: "#9ca3f5", idleTaskSurface: "#1b2847", confirmationSurface: "#173322", confirmationForeground: "#b8dc5c",
  findHighlight: "#47370c", findHighlightActive: "#d6a024",
  terminalBg: "#02181f", terminalFg: "#d4e6e8", terminalCursor: "#3bc4ba",
  ansi: ["#153844", "#f57673", "#9ec43b", "#e3b33d", "#52a8e8", "#e87db5", "#3bc4ba", "#bdd4d6", "#587c85", "#ff9996", "#b8dc5c", "#f5cb66", "#7ec2f5", "#f5a3ce", "#6ee0d8", "#edf7f8"],
  tooltip: "#174250", tooltipForeground: "#e6f4f5", tooltipTag: "#225363", tooltipTagForeground: "#c2dbde",
  syntax: {
    keyword: "#9ec43b", string: "#3bc4ba", stringSpecial: "#f57673", value: "#3bc4ba", constant: "#f08c54",
    type: "#e3b33d", function: "#52a8e8", property: "#52a8e8", parameter: "#c2d9dc", tag: "#52a8e8",
    comment: "#89abb2", punctuation: "#a6c3c8", meta: "#f08c54",
  },
});

// Obsidian Citrus: Smoky charcoal obsidian with vivid citrus-lime, magenta, and gold syntax.
export const obsidianCitrusLight = fullTheme({
  dark: false, ink: [45, 42, 46], brandRgb: [62, 110, 20],
  background: "#f5f4ef", backgroundAlt: "rgba(232, 230, 223, 0.74)", backgroundWinAlt: "#eceae2",
  header: "#f5f4ef", sidebar: "#e6e3da", card: "#fefdfb", popover: "#ffffff", menu: "#ffffff",
  foreground: "#272428", foregroundSubtle: "#544f57", foregroundSubtlest: "#5d5860", foregroundInverse: "#fefdfb",
  brand: "#3e6e14", iconBlue: "#186b7d", accent: "#e4f0d5", primary: "#3e6e14", primaryForeground: "#ffffff",
  secondary: "#e6e3da", ring: "#335c10",
  success: "#2a7026", successForeground: "#ffffff", warning: "#8f5300", warningForeground: "#ffffff",
  destructive: "#b81f4d", destructiveForeground: "#ffffff",
  idleTask: "#6e46b8", idleTaskSurface: "#efeaf9", confirmationSurface: "#e2f2e0", confirmationForeground: "#2a7026",
  findHighlight: "#fcedc4", findHighlightActive: "#ebae34",
  terminalBg: "#faf9f5", terminalFg: "#272428", terminalCursor: "#3e6e14",
  ansi: ["#423e44", "#b81f4d", "#3e6e14", "#8f5300", "#186b7d", "#7346ba", "#126d82", "#8e8a90", "#69636b", "#d43564", "#518c1c", "#b0700a", "#26869c", "#8f61d4", "#1b8ba6", "#1c1a1d"],
  tooltip: "#272428", tooltipForeground: "#f6f5f0", tooltipTag: "#3d3940", tooltipTagForeground: "#dedae0",
  syntax: {
    keyword: "#b81f4d", string: "#875600", stringSpecial: "#9e4808", value: "#6e46b8", constant: "#6e46b8",
    type: "#186b7d", function: "#3e6e14", property: "#272428", parameter: "#9c4a08", tag: "#b81f4d",
    comment: "#605a63", punctuation: "#4c474f", meta: "#7346ba",
  },
});

export const obsidianCitrusDark = fullTheme({
  dark: true, ink: [252, 252, 250], brandRgb: [169, 220, 118],
  background: "#1c1a1e", backgroundAlt: "rgba(20, 18, 22, 0.78)", backgroundWinAlt: "#141216",
  header: "#1c1a1e", sidebar: "#141216", card: "#27242a", popover: "#302d34", menu: "#302d34",
  foreground: "#f7f6f2", foregroundSubtle: "#c2bdc7", foregroundSubtlest: "#ada7b3", foregroundInverse: "#141216",
  brand: "#a9dc76", iconBlue: "#78dce8", accent: "#2f3c24", primary: "#a9dc76", primaryForeground: "#141e09",
  secondary: "#302c33", ring: "#a9dc76",
  success: "#86dc80", successForeground: "#0c1f0a", warning: "#ffd866", warningForeground: "#221a02",
  destructive: "#ff7294", destructiveForeground: "#24060e",
  idleTask: "#ab9df2", idleTaskSurface: "#2c2645", confirmationSurface: "#20331e", confirmationForeground: "#a8eb9e",
  findHighlight: "#4f3e10", findHighlightActive: "#ffd866",
  terminalBg: "#141216", terminalFg: "#f7f6f2", terminalCursor: "#a9dc76",
  ansi: ["#38343c", "#ff7294", "#a9dc76", "#ffd866", "#78dce8", "#ab9df2", "#78dce8", "#d6d2da", "#76707c", "#ff96b0", "#c2eb98", "#ffe494", "#a3e8f0", "#c4b9fa", "#a3e8f0", "#ffffff"],
  tooltip: "#38343d", tooltipForeground: "#fcfcfa", tooltipTag: "#4a4550", tooltipTagForeground: "#dbd6e0",
  syntax: {
    keyword: "#ff7294", string: "#ffd866", stringSpecial: "#fc9867", value: "#ab9df2", constant: "#ab9df2",
    type: "#78dce8", function: "#a9dc76", property: "#f7f6f2", parameter: "#fc9867", tag: "#ff7294",
    comment: "#a8a1b0", punctuation: "#c7c2cc", meta: "#ab9df2",
  },
});

// Neon Twilight: Retro twilight violet with electric magenta, laser cyan, and gold syntax.
export const neonTwilightLight = fullTheme({
  dark: false, ink: [42, 31, 61], brandRgb: [163, 27, 125],
  background: "#f5f1fc", backgroundAlt: "rgba(232, 224, 246, 0.74)", backgroundWinAlt: "#ede6f8",
  header: "#f5f1fc", sidebar: "#e6ddf5", card: "#fefdff", popover: "#ffffff", menu: "#ffffff",
  foreground: "#271c3a", foregroundSubtle: "#574870", foregroundSubtlest: "#60517a", foregroundInverse: "#fefdff",
  brand: "#a31b7d", iconBlue: "#0e6785", accent: "#f6dff0", primary: "#a31b7d", primaryForeground: "#ffffff",
  secondary: "#e6ddf5", ring: "#8f156d",
  success: "#176e4a", successForeground: "#ffffff", warning: "#964f04", warningForeground: "#ffffff",
  destructive: "#bf1e42", destructiveForeground: "#ffffff",
  idleTask: "#643cc9", idleTaskSurface: "#ece6fa", confirmationSurface: "#dff2ea", confirmationForeground: "#176e4a",
  findHighlight: "#fcedcc", findHighlightActive: "#f0af38",
  terminalBg: "#f9f6fd", terminalFg: "#271c3a", terminalCursor: "#a31b7d",
  ansi: ["#42345c", "#bf1e42", "#176e4a", "#964f04", "#2858c2", "#a31b7d", "#0e6785", "#9387a8", "#695b82", "#d9385b", "#228f61", "#b86f12", "#4071db", "#bf3498", "#1686ab", "#1d142b"],
  tooltip: "#271c3a", tooltipForeground: "#f5f1fc", tooltipTag: "#3d2d59", tooltipTagForeground: "#dfd6f0",
  syntax: {
    keyword: "#8c2b9e", string: "#9c4b00", stringSpecial: "#a31b7d", value: "#b32461", constant: "#a31b7d",
    type: "#0e6785", function: "#0e6785", property: "#a31b7d", parameter: "#643cc9", tag: "#bf1e42",
    comment: "#60527a", punctuation: "#4d4066", meta: "#643cc9",
  },
});

export const neonTwilightDark = fullTheme({
  dark: true, ink: [244, 236, 255], brandRgb: [255, 126, 219],
  background: "#181526", backgroundAlt: "rgba(17, 14, 28, 0.78)", backgroundWinAlt: "#110e1c",
  header: "#181526", sidebar: "#110e1c", card: "#231e36", popover: "#2b2542", menu: "#2b2542",
  foreground: "#f2ecfc", foregroundSubtle: "#bfb4d4", foregroundSubtlest: "#aa9ec2", foregroundInverse: "#110e1c",
  brand: "#ff7edb", iconBlue: "#52e5f5", accent: "#422245", primary: "#ff7edb", primaryForeground: "#22071e",
  secondary: "#2c2642", ring: "#ff7edb",
  success: "#6ee8a8", successForeground: "#062112", warning: "#fede5d", warningForeground: "#221a02",
  destructive: "#fe6e7e", destructiveForeground: "#24060a",
  idleTask: "#b99eff", idleTaskSurface: "#2c224d", confirmationSurface: "#19332a", confirmationForeground: "#92f2c0",
  findHighlight: "#4f3c10", findHighlightActive: "#fede5d",
  terminalBg: "#110e1c", terminalFg: "#f2ecfc", terminalCursor: "#ff7edb",
  ansi: ["#342d4f", "#fe6e7e", "#6ee8a8", "#fede5d", "#6ec2ff", "#ff7edb", "#52e5f5", "#d4cbe6", "#736694", "#ff96a3", "#98f2c2", "#ffea8f", "#99d4ff", "#ffa8e6", "#8ef0fa", "#ffffff"],
  tooltip: "#332c4d", tooltipForeground: "#f7f3ff", tooltipTag: "#443b66", tooltipTagForeground: "#dad0ed",
  syntax: {
    keyword: "#fede5d", string: "#ff9e75", stringSpecial: "#ff7edb", value: "#f97e72", constant: "#ff7edb",
    type: "#52e5f5", function: "#52e5f5", property: "#ff7edb", parameter: "#b99eff", tag: "#6ee8a8",
    comment: "#a89cc2", punctuation: "#cfc4e3", meta: "#fede5d",
  },
});

// Studio Graphite: Balanced studio charcoal, crisp sky-blue accents, and classic coder syntax.
export const studioGraphiteLight = fullTheme({
  dark: false, ink: [46, 52, 64], brandRgb: [27, 94, 194],
  background: "#f5f6f8", backgroundAlt: "rgba(232, 234, 238, 0.74)", backgroundWinAlt: "#edeff2",
  header: "#f5f6f8", sidebar: "#e6e8ed", card: "#ffffff", popover: "#ffffff", menu: "#ffffff",
  foreground: "#23272e", foregroundSubtle: "#505663", foregroundSubtlest: "#5a606e", foregroundInverse: "#ffffff",
  brand: "#1b5ec2", iconBlue: "#0c6b78", accent: "#dce8fc", primary: "#1b5ec2", primaryForeground: "#ffffff",
  secondary: "#e6e8ed", ring: "#1650a8",
  success: "#2c6e2f", successForeground: "#ffffff", warning: "#8f5400", warningForeground: "#ffffff",
  destructive: "#b82e36", destructiveForeground: "#ffffff",
  idleTask: "#8238a8", idleTaskSurface: "#f2e8f8", confirmationSurface: "#e0f0e2", confirmationForeground: "#2c6e2f",
  findHighlight: "#fcedcc", findHighlightActive: "#ebb344",
  terminalBg: "#fafafa", terminalFg: "#23272e", terminalCursor: "#1b5ec2",
  ansi: ["#383a42", "#b82e36", "#2c6e2f", "#8f5400", "#1b5ec2", "#8238a8", "#0c6b78", "#8d919c", "#646875", "#d4444c", "#3c8c40", "#b0700a", "#3275db", "#9d50c4", "#148999", "#191c22"],
  tooltip: "#23272e", tooltipForeground: "#f5f6f8", tooltipTag: "#383e4a", tooltipTagForeground: "#d8dce6",
  syntax: {
    keyword: "#8238a8", string: "#2c6e2f", stringSpecial: "#0c6b78", value: "#8f5400", constant: "#8f5400",
    type: "#8f5400", function: "#1b5ec2", property: "#b82e36", parameter: "#23272e", tag: "#b82e36",
    comment: "#5c6270", punctuation: "#484e5c", meta: "#8238a8",
  },
});

export const studioGraphiteDark = fullTheme({
  dark: true, ink: [188, 196, 210], brandRgb: [97, 175, 239],
  background: "#1a1d24", backgroundAlt: "rgba(19, 21, 26, 0.78)", backgroundWinAlt: "#13151a",
  header: "#1a1d24", sidebar: "#13151a", card: "#232731", popover: "#2b303c", menu: "#2b303c",
  foreground: "#dcdfe4", foregroundSubtle: "#abb2bf", foregroundSubtlest: "#969eab", foregroundInverse: "#13151a",
  brand: "#61afef", iconBlue: "#56b6c2", accent: "#21364d", primary: "#61afef", primaryForeground: "#0a1724",
  secondary: "#2b303c", ring: "#61afef",
  success: "#98c379", successForeground: "#121f0a", warning: "#e5c07b", warningForeground: "#221804",
  destructive: "#f0848e", destructiveForeground: "#24080a",
  idleTask: "#c678dd", idleTaskSurface: "#32243d", confirmationSurface: "#203321", confirmationForeground: "#b2d996",
  findHighlight: "#4a3c16", findHighlightActive: "#e5c07b",
  terminalBg: "#13151a", terminalFg: "#dcdfe4", terminalCursor: "#61afef",
  ansi: ["#313642", "#e87882", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#c8ccd4", "#6e7687", "#ff99a2", "#b4db98", "#f5d69b", "#8bc7f7", "#da99ed", "#7ed1db", "#f2f4f8"],
  tooltip: "#323846", tooltipForeground: "#edf0f5", tooltipTag: "#414859", tooltipTagForeground: "#cdd3de",
  syntax: {
    keyword: "#c678dd", string: "#98c379", stringSpecial: "#56b6c2", value: "#d19a66", constant: "#d19a66",
    type: "#e5c07b", function: "#61afef", property: "#e87882", parameter: "#dcdfe4", tag: "#e87882",
    comment: "#959eab", punctuation: "#b6becb", meta: "#c678dd",
  },
});
