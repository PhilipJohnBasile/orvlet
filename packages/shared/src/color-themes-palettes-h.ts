// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Built-in theme palettes, part 8 (specs/themes.md): Pastel Mocha, Moss Paper, Mirage Gold, Vampire Plum.
// Curated developer palettes inspired by standout VS Code showcase color moods, with calibrated syntax tokens.
import { fullTheme } from "./color-themes-builder.js";

// Pastel Mocha: Creamy latte, cozy mocha slate, and soothing pastel-mauve syntax.
export const pastelMochaLight = fullTheme({
  dark: false, ink: [76, 79, 105], brandRgb: [114, 57, 201],
  background: "#eff1f5", backgroundAlt: "rgba(227, 230, 238, 0.74)", backgroundWinAlt: "#e6e9ef",
  header: "#eff1f5", sidebar: "#e0e4ec", card: "#fcfdff", popover: "#ffffff", menu: "#ffffff",
  foreground: "#2b2e42", foregroundSubtle: "#484c66", foregroundSubtlest: "#515570", foregroundInverse: "#fcfdff",
  brand: "#7239c9", iconBlue: "#1e5ec9", accent: "#e8e0fa", primary: "#7239c9", primaryForeground: "#ffffff",
  secondary: "#e0e4ec", ring: "#632eb8",
  success: "#266e2c", successForeground: "#ffffff", warning: "#965106", warningForeground: "#ffffff",
  destructive: "#b82038", destructiveForeground: "#ffffff",
  idleTask: "#6a48c4", idleTaskSurface: "#ede8fa", confirmationSurface: "#e0f2e3", confirmationForeground: "#266e2c",
  findHighlight: "#fcedcc", findHighlightActive: "#ebb448",
  terminalBg: "#f5f7fa", terminalFg: "#2b2e42", terminalCursor: "#7239c9",
  ansi: ["#4c4f69", "#b82038", "#266e2c", "#965106", "#1e5ec9", "#8c32a8", "#126b75", "#8c8fa1", "#6c6f85", "#d4354e", "#368c3d", "#b56f14", "#3375e0", "#a64ac4", "#1b8a96", "#202333"],
  tooltip: "#2b2e42", tooltipForeground: "#eff1f5", tooltipTag: "#40445e", tooltipTagForeground: "#d6dae6",
  syntax: {
    keyword: "#7239c9", string: "#266e2c", stringSpecial: "#9e3b78", value: "#9c4b08", constant: "#a64514",
    type: "#8f5700", function: "#1e5ec9", property: "#146b75", parameter: "#a62e42", tag: "#1e5ec9",
    comment: "#5e637d", punctuation: "#4c516b", meta: "#8c32a8",
  },
});

export const pastelMochaDark = fullTheme({
  dark: true, ink: [205, 214, 244], brandRgb: [203, 166, 247],
  background: "#181825", backgroundAlt: "rgba(17, 17, 27, 0.78)", backgroundWinAlt: "#11111b",
  header: "#181825", sidebar: "#11111b", card: "#232334", popover: "#2b2b40", menu: "#2b2b40",
  foreground: "#cdd6f4", foregroundSubtle: "#a6adc8", foregroundSubtlest: "#969db8", foregroundInverse: "#11111b",
  brand: "#cba6f7", iconBlue: "#89b4fa", accent: "#34294a", primary: "#cba6f7", primaryForeground: "#171124",
  secondary: "#2b2c3e", ring: "#cba6f7",
  success: "#a6e3a1", successForeground: "#0d1f0d", warning: "#f9e2af", warningForeground: "#221b06",
  destructive: "#f38ba8", destructiveForeground: "#240812",
  idleTask: "#b4befe", idleTaskSurface: "#262847", confirmationSurface: "#1e3322", confirmationForeground: "#bceeb8",
  findHighlight: "#4a3b18", findHighlightActive: "#fab387",
  terminalBg: "#11111b", terminalFg: "#cdd6f4", terminalCursor: "#cba6f7",
  ansi: ["#313244", "#f38ba8", "#a6e3a1", "#f9e2af", "#89b4fa", "#cba6f7", "#94e2d5", "#bac2de", "#6c7086", "#ffa8c0", "#c2f2be", "#fff0cc", "#a8caff", "#dfc4ff", "#b3f0e6", "#eef2ff"],
  tooltip: "#313244", tooltipForeground: "#eef2ff", tooltipTag: "#45475a", tooltipTagForeground: "#cdd6f4",
  syntax: {
    keyword: "#cba6f7", string: "#a6e3a1", stringSpecial: "#f5c2e7", value: "#fab387", constant: "#fab387",
    type: "#f9e2af", function: "#89b4fa", property: "#94e2d5", parameter: "#eba0ac", tag: "#89b4fa",
    comment: "#99a1bc", punctuation: "#bac2de", meta: "#f5c2e7",
  },
});

// Moss Paper: Warm botanical parchment, soft forest-olive slate, and leafy moss syntax.
export const mossPaperLight = fullTheme({
  dark: false, ink: [65, 76, 66], brandRgb: [71, 108, 42],
  background: "#f5efde", backgroundAlt: "rgba(234, 226, 204, 0.74)", backgroundWinAlt: "#ede5cf",
  header: "#f5efde", sidebar: "#e8dfc6", card: "#fdfaf0", popover: "#fffdf7", menu: "#fffdf7",
  foreground: "#2d3830", foregroundSubtle: "#424e44", foregroundSubtlest: "#4c584d", foregroundInverse: "#fdfaf0",
  brand: "#476c2a", iconBlue: "#28617a", accent: "#e4ebd2", primary: "#476c2a", primaryForeground: "#fffdf7",
  secondary: "#e8dfc6", ring: "#3d5e23",
  success: "#2d6e44", successForeground: "#ffffff", warning: "#8f5404", warningForeground: "#ffffff",
  destructive: "#b33436", destructiveForeground: "#ffffff",
  idleTask: "#804574", idleTaskSurface: "#f3e8f0", confirmationSurface: "#e4f0e0", confirmationForeground: "#2d6e44",
  findHighlight: "#f7ecc6", findHighlightActive: "#dfa842",
  terminalBg: "#f9f4e6", terminalFg: "#2d3830", terminalCursor: "#476c2a",
  ansi: ["#465249", "#b33436", "#476c2a", "#8f5404", "#28617a", "#824678", "#226b5c", "#8f9687", "#69736b", "#cc4b4d", "#5c8a36", "#b07114", "#397c99", "#9e5c94", "#2e8a77", "#212b24"],
  tooltip: "#2d3830", tooltipForeground: "#f7f2e3", tooltipTag: "#404f44", tooltipTagForeground: "#dce3d6",
  syntax: {
    keyword: "#b33436", string: "#476c2a", stringSpecial: "#226b5c", value: "#824678", constant: "#824678",
    type: "#8f5404", function: "#476c2a", property: "#28617a", parameter: "#3b473e", tag: "#9e4816",
    comment: "#5d695f", punctuation: "#4c5950", meta: "#9e4816",
  },
});

export const mossPaperDark = fullTheme({
  dark: true, ink: [211, 198, 170], brandRgb: [167, 192, 128],
  background: "#1c2225", backgroundAlt: "rgba(20, 25, 27, 0.78)", backgroundWinAlt: "#14191b",
  header: "#1c2225", sidebar: "#14191b", card: "#262e32", popover: "#2f383d", menu: "#2f383d",
  foreground: "#dcd3bd", foregroundSubtle: "#b8b19f", foregroundSubtlest: "#afa998", foregroundInverse: "#14191b",
  brand: "#a7c080", iconBlue: "#7fbbb3", accent: "#2d3a2c", primary: "#a7c080", primaryForeground: "#141c0d",
  secondary: "#2f383c", ring: "#a7c080",
  success: "#83c092", successForeground: "#0d1f12", warning: "#dbbc7f", warningForeground: "#201706",
  destructive: "#f28c8e", destructiveForeground: "#220a0a",
  idleTask: "#d699b6", idleTaskSurface: "#362834", confirmationSurface: "#223628", confirmationForeground: "#a2d6ae",
  findHighlight: "#473c1c", findHighlightActive: "#d4a652",
  terminalBg: "#14191b", terminalFg: "#dcd3bd", terminalCursor: "#a7c080",
  ansi: ["#374247", "#e67e80", "#a7c080", "#dbbc7f", "#7fbbb3", "#d699b6", "#83c092", "#d3c6aa", "#7a8478", "#f79c9e", "#bed69a", "#ebd29f", "#9fd4cd", "#e8b4cd", "#a3d9b0", "#f2ead8"],
  tooltip: "#343f44", tooltipForeground: "#ebe3cf", tooltipTag: "#435057", tooltipTagForeground: "#cfc6b0",
  syntax: {
    keyword: "#e67e80", string: "#a7c080", stringSpecial: "#83c092", value: "#d699b6", constant: "#d699b6",
    type: "#dbbc7f", function: "#a7c080", property: "#7fbbb3", parameter: "#d3c6aa", tag: "#e69875",
    comment: "#9ea896", punctuation: "#bdb5a2", meta: "#e69875",
  },
});

// Mirage Gold: Crisp cool ink, twilight maritime mirage, and luminous marigold accents.
export const mirageGoldLight = fullTheme({
  dark: false, ink: [42, 48, 59], brandRgb: [166, 86, 0],
  background: "#f4f6f8", backgroundAlt: "rgba(230, 234, 240, 0.74)", backgroundWinAlt: "#ebeff3",
  header: "#f4f6f8", sidebar: "#e4e8ee", card: "#ffffff", popover: "#ffffff", menu: "#ffffff",
  foreground: "#222730", foregroundSubtle: "#4e5663", foregroundSubtlest: "#57606e", foregroundInverse: "#ffffff",
  brand: "#9c4f00", iconBlue: "#1d609e", accent: "#faecd4", primary: "#9c4f00", primaryForeground: "#ffffff",
  secondary: "#e4e8ee", ring: "#8a4500",
  success: "#3d6e10", successForeground: "#ffffff", warning: "#8f4e04", warningForeground: "#ffffff",
  destructive: "#b82c2c", destructiveForeground: "#ffffff",
  idleTask: "#6e47ad", idleTaskSurface: "#efeaf8", confirmationSurface: "#e4f0da", confirmationForeground: "#3d6e10",
  findHighlight: "#fceec8", findHighlightActive: "#f2ae38",
  terminalBg: "#f8fafb", terminalFg: "#222730", terminalCursor: "#9c4f00",
  ansi: ["#3d4452", "#b82c2c", "#3d6e10", "#9c4f00", "#1d609e", "#7646b0", "#167067", "#8a929e", "#636c7a", "#d44444", "#528c1c", "#bd6c0a", "#3078bd", "#8f5ec9", "#1e8f84", "#171b22"],
  tooltip: "#222730", tooltipForeground: "#f4f6f8", tooltipTag: "#363d4a", tooltipTagForeground: "#d8dfe8",
  syntax: {
    keyword: "#a84c00", string: "#436e12", stringSpecial: "#167067", value: "#7646b0", constant: "#7646b0",
    type: "#1d609e", function: "#965400", property: "#167067", parameter: "#3d4452", tag: "#1d609e",
    comment: "#5a6370", punctuation: "#474f5c", meta: "#8f4e04",
  },
});

export const mirageGoldDark = fullTheme({
  dark: true, ink: [203, 204, 198], brandRgb: [255, 180, 84],
  background: "#0d1017", backgroundAlt: "rgba(10, 12, 18, 0.78)", backgroundWinAlt: "#080a0f",
  header: "#0d1017", sidebar: "#080a0f", card: "#161b26", popover: "#1e2433", menu: "#1e2433",
  foreground: "#dcdde0", foregroundSubtle: "#a6aebd", foregroundSubtlest: "#919aa8", foregroundInverse: "#080a0f",
  brand: "#ffb454", iconBlue: "#59c2ff", accent: "#332818", primary: "#ffb454", primaryForeground: "#1c1202",
  secondary: "#1e2433", ring: "#ffb454",
  success: "#aad94c", successForeground: "#121d04", warning: "#f2c15a", warningForeground: "#1e1404",
  destructive: "#f07178", destructiveForeground: "#220608",
  idleTask: "#d2a6ff", idleTaskSurface: "#271f3b", confirmationSurface: "#1c2c16", confirmationForeground: "#c4eb75",
  findHighlight: "#47350e", findHighlightActive: "#e6a032",
  terminalBg: "#080a0f", terminalFg: "#dcdde0", terminalCursor: "#ffb454",
  ansi: ["#252c3b", "#f07178", "#aad94c", "#ffb454", "#59c2ff", "#d2a6ff", "#95e6cb", "#bfbdb6", "#636b7a", "#ff949a", "#c4eb75", "#ffcf82", "#87d4ff", "#e2c4ff", "#b8f2df", "#f5f6f8"],
  tooltip: "#252c3d", tooltipForeground: "#eef0f5", tooltipTag: "#343e54", tooltipTagForeground: "#ccd2de",
  syntax: {
    keyword: "#ff8f40", string: "#aad94c", stringSpecial: "#95e6cb", value: "#d2a6ff", constant: "#d2a6ff",
    type: "#59c2ff", function: "#ffb454", property: "#95e6cb", parameter: "#d2a6ff", tag: "#59c2ff",
    comment: "#8f99ab", punctuation: "#aeb6c4", meta: "#e6b450",
  },
});

// Vampire Plum: Nocturnal graphite-plum with electric orchid, rose-pink, and mint syntax.
export const vampirePlumLight = fullTheme({
  dark: false, ink: [40, 42, 54], brandRgb: [107, 52, 201],
  background: "#f4f3fa", backgroundAlt: "rgba(231, 229, 242, 0.74)", backgroundWinAlt: "#ebe9f5",
  header: "#f4f3fa", sidebar: "#e3e0f0", card: "#fefeff", popover: "#ffffff", menu: "#ffffff",
  foreground: "#232533", foregroundSubtle: "#4f526b", foregroundSubtlest: "#595c78", foregroundInverse: "#fefeff",
  brand: "#6b34c9", iconBlue: "#0e6782", accent: "#e8dffb", primary: "#6b34c9", primaryForeground: "#ffffff",
  secondary: "#e3e0f0", ring: "#5c2ab5",
  success: "#176e3c", successForeground: "#ffffff", warning: "#964f04", warningForeground: "#ffffff",
  destructive: "#b8224a", destructiveForeground: "#ffffff",
  idleTask: "#a1227d", idleTaskSurface: "#f7e5f2", confirmationSurface: "#dff2e6", confirmationForeground: "#176e3c",
  findHighlight: "#fcedcc", findHighlightActive: "#ebb244",
  terminalBg: "#f8f7fc", terminalFg: "#232533", terminalCursor: "#6b34c9",
  ansi: ["#3c3e52", "#b8224a", "#176e3c", "#964f04", "#2e54bd", "#a1227d", "#0e6782", "#8e90a6", "#646782", "#d43b64", "#228f50", "#b86e14", "#456cd4", "#bd3a96", "#1685a6", "#191a26"],
  tooltip: "#232533", tooltipForeground: "#f4f3fa", tooltipTag: "#383a4f", tooltipTagForeground: "#d8d9eb",
  syntax: {
    keyword: "#a82078", string: "#855800", stringSpecial: "#b8224a", value: "#6b34c9", constant: "#6b34c9",
    type: "#0e6782", function: "#176e3c", property: "#0e6782", parameter: "#964f04", tag: "#a82078",
    comment: "#585c7a", punctuation: "#44475e", meta: "#6b34c9",
  },
});

export const vampirePlumDark = fullTheme({
  dark: true, ink: [248, 248, 242], brandRgb: [189, 147, 249],
  background: "#191a24", backgroundAlt: "rgba(18, 19, 27, 0.78)", backgroundWinAlt: "#12131b",
  header: "#191a24", sidebar: "#12131b", card: "#232533", popover: "#2b2d3e", menu: "#2b2d3e",
  foreground: "#f4f4ee", foregroundSubtle: "#babcd0", foregroundSubtlest: "#a4a7bf", foregroundInverse: "#12131b",
  brand: "#bd93f9", iconBlue: "#8be9fd", accent: "#34284d", primary: "#bd93f9", primaryForeground: "#150e24",
  secondary: "#2d3042", ring: "#bd93f9",
  success: "#50fa7b", successForeground: "#06210d", warning: "#ffb86c", warningForeground: "#221304",
  destructive: "#ff7988", destructiveForeground: "#24060a",
  idleTask: "#ff79c6", idleTaskSurface: "#3d2238", confirmationSurface: "#173321", confirmationForeground: "#82fca0",
  findHighlight: "#4f3e14", findHighlightActive: "#f1fa8c",
  terminalBg: "#12131b", terminalFg: "#f4f4ee", terminalCursor: "#bd93f9",
  ansi: ["#34374a", "#ff7988", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#d6d6d0", "#696e8c", "#ff9ca8", "#82fca0", "#f7fcad", "#d4b5ff", "#ffa1d7", "#b0f2ff", "#ffffff"],
  tooltip: "#323548", tooltipForeground: "#f8f8f2", tooltipTag: "#44475a", tooltipTagForeground: "#dcdce8",
  syntax: {
    keyword: "#ff79c6", string: "#f1fa8c", stringSpecial: "#ff7988", value: "#bd93f9", constant: "#bd93f9",
    type: "#8be9fd", function: "#50fa7b", property: "#8be9fd", parameter: "#ffb86c", tag: "#ff79c6",
    comment: "#9ea5c4", punctuation: "#d0d2e0", meta: "#bd93f9",
  },
});
