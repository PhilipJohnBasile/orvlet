// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Built-in Dim theme palettes, part 6 (specs/themes.md): Solstice Teal, Obsidian Citrus, Neon Twilight,
// Studio Graphite, Mint Obsidian, Charcoal Apricot, Inky Paper, Wave Indigo.
import { fullTheme } from "./color-themes-builder.js";

export const solsticeTealDim = fullTheme({
  dark: true, dim: true, ink: [212, 230, 232], brandRgb: [72, 206, 196],
  background: "#0d313d", backgroundAlt: "rgba(9, 39, 49, 0.78)", backgroundWinAlt: "#092731",
  header: "#0d313d", sidebar: "#092731", card: "#153d4b", popover: "#1d4857", menu: "#1d4857",
  foreground: "#def0f2", foregroundSubtle: "#b2cfd4", foregroundSubtlest: "#a0c0c6", foregroundInverse: "#092731",
  brand: "#52d1c7", iconBlue: "#6eb8f0", accent: "#174f59", primary: "#52d1c7", primaryForeground: "#042120",
  secondary: "#1c4654", ring: "#52d1c7",
  success: "#add152", successForeground: "#162004", warning: "#ebc054", warningForeground: "#221802",
  destructive: "#ff9996", destructiveForeground: "#240808",
  idleTask: "#adb3fa", idleTaskSurface: "#263659", confirmationSurface: "#20422e", confirmationForeground: "#c6e670",
  findHighlight: "#594510", findHighlightActive: "#e3ae34",
  terminalBg: "#092731", terminalFg: "#def0f2", terminalCursor: "#52d1c7",
  ansi: ["#214b59", "#fa8b88", "#add152", "#ebc054", "#6eb8f0", "#f094c2", "#52d1c7", "#cae0e2", "#6c919c", "#ffa8a6", "#c6e670", "#f7d478", "#96cef8", "#f7b4d6", "#80e6de", "#f0f9fa"],
  menuHover: "#245466", cardSelected: "#1d4857", tooltip: "#225161", tooltipForeground: "#ebf7f8", tooltipTag: "#2e6578", tooltipTagForeground: "#cce2e4",
  syntax: {
    keyword: "#add152", string: "#52d1c7", stringSpecial: "#fa8b88", value: "#52d1c7", constant: "#f79f6b",
    type: "#ebc054", function: "#6eb8f0", property: "#6eb8f0", parameter: "#d0e4e6", tag: "#6eb8f0",
    comment: "#9ec0c6", punctuation: "#bad4d8", meta: "#f79f6b",
  },
});

export const obsidianCitrusDim = fullTheme({
  dark: true, dim: true, ink: [248, 246, 242], brandRgb: [178, 226, 130],
  background: "#2a272c", backgroundAlt: "rgba(33, 30, 35, 0.78)", backgroundWinAlt: "#211e23",
  header: "#2a272c", sidebar: "#211e23", card: "#353138", popover: "#3f3a42", menu: "#3f3a42",
  foreground: "#f7f5f0", foregroundSubtle: "#ccc7d1", foregroundSubtlest: "#bab4c0", foregroundInverse: "#211e23",
  brand: "#b6e388", iconBlue: "#8be3ee", accent: "#3d4d2f", primary: "#b6e388", primaryForeground: "#16210a",
  secondary: "#3f3a42", ring: "#b6e388",
  success: "#94e38e", successForeground: "#0d210b", warning: "#ffe07d", warningForeground: "#241c02",
  destructive: "#ff88a6", destructiveForeground: "#260710",
  idleTask: "#b9adfa", idleTaskSurface: "#393259", confirmationSurface: "#2a4228", confirmationForeground: "#b6f0ad",
  findHighlight: "#5e4c14", findHighlightActive: "#ffe07d",
  terminalBg: "#211e23", terminalFg: "#f7f5f0", terminalCursor: "#b6e388",
  ansi: ["#47424c", "#ff88a6", "#b6e388", "#ffe07d", "#8be3ee", "#b9adfa", "#8be3ee", "#dedae2", "#888290", "#ffa8be", "#ccf0a8", "#ffea9e", "#b0edf5", "#d0c6fc", "#b0edf5", "#ffffff"],
  menuHover: "#4a444f", cardSelected: "#3f3a42", tooltip: "#47424c", tooltipForeground: "#fcfaf5", tooltipTag: "#595360", tooltipTagForeground: "#e0dbe4",
  syntax: {
    keyword: "#ff88a6", string: "#ffe07d", stringSpecial: "#ffa87d", value: "#b9adfa", constant: "#b9adfa",
    type: "#8be3ee", function: "#b6e388", property: "#f7f5f0", parameter: "#ffa87d", tag: "#ff88a6",
    comment: "#b8b1c0", punctuation: "#d2cdd8", meta: "#b9adfa",
  },
});

export const neonTwilightDim = fullTheme({
  dark: true, dim: true, ink: [244, 238, 255], brandRgb: [255, 140, 224],
  background: "#252136", backgroundAlt: "rgba(30, 26, 44, 0.78)", backgroundWinAlt: "#1e1a2c",
  header: "#252136", sidebar: "#1e1a2c", card: "#302b46", popover: "#393354", menu: "#393354",
  foreground: "#f4effd", foregroundSubtle: "#cabfde", foregroundSubtlest: "#b8accf", foregroundInverse: "#1e1a2c",
  brand: "#ff94e1", iconBlue: "#6eeaf7", accent: "#522c56", primary: "#ff94e1", primaryForeground: "#240820",
  secondary: "#3a3454", ring: "#ff94e1",
  success: "#82edb6", successForeground: "#082414", warning: "#fee478", warningForeground: "#241c02",
  destructive: "#ff8594", destructiveForeground: "#26070b",
  idleTask: "#c6b0ff", idleTaskSurface: "#392e5e", confirmationSurface: "#244236", confirmationForeground: "#a3f5cb",
  findHighlight: "#5e4a14", findHighlightActive: "#fee478",
  terminalBg: "#1e1a2c", terminalFg: "#f4effd", terminalCursor: "#ff94e1",
  ansi: ["#433b63", "#ff8594", "#82edb6", "#fee478", "#85ccff", "#ff94e1", "#6eeaf7", "#dcd4ed", "#8578a8", "#ffa6b1", "#a8f5cc", "#ffeea3", "#adddff", "#ffb5eb", "#9ef2fa", "#ffffff"],
  menuHover: "#453e66", cardSelected: "#393354", tooltip: "#423b61", tooltipForeground: "#f8f4ff", tooltipTag: "#544b7a", tooltipTagForeground: "#dfd6f2",
  syntax: {
    keyword: "#fee478", string: "#ffad8a", stringSpecial: "#ff94e1", value: "#fa9186", constant: "#ff94e1",
    type: "#6eeaf7", function: "#6eeaf7", property: "#ff94e1", parameter: "#c6b0ff", tag: "#82edb6",
    comment: "#b6aacc", punctuation: "#d6cce8", meta: "#fee478",
  },
});

export const studioGraphiteDim = fullTheme({
  dark: true, dim: true, ink: [212, 218, 228], brandRgb: [115, 186, 245],
  background: "#262a33", backgroundAlt: "rgba(31, 34, 42, 0.78)", backgroundWinAlt: "#1f222a",
  header: "#262a33", sidebar: "#1f222a", card: "#303540", popover: "#393f4d", menu: "#393f4d",
  foreground: "#e4e7ec", foregroundSubtle: "#bcc3cf", foregroundSubtlest: "#aab2c0", foregroundInverse: "#1f222a",
  brand: "#78bcf5", iconBlue: "#6dc4cf", accent: "#2b445e", primary: "#78bcf5", primaryForeground: "#0c1926",
  secondary: "#383e4b", ring: "#78bcf5",
  success: "#a6cf89", successForeground: "#14220b", warning: "#edd08f", warningForeground: "#241a04",
  destructive: "#fc9aa3", destructiveForeground: "#26080b",
  idleTask: "#d48ee6", idleTaskSurface: "#3e2f4a", confirmationSurface: "#293f2a", confirmationForeground: "#bee0a5",
  findHighlight: "#57481c", findHighlightActive: "#edd08f",
  terminalBg: "#1f222a", terminalFg: "#e4e7ec", terminalCursor: "#78bcf5",
  ansi: ["#404654", "#f28c95", "#a6cf89", "#edd08f", "#78bcf5", "#d48ee6", "#6dc4cf", "#d4d8e0", "#7e8799", "#ffaab2", "#c0e0a6", "#f7e0ad", "#9ed0fa", "#e4aef2", "#94dae3", "#f4f6fa"],
  menuHover: "#434a5c", cardSelected: "#393f4d", tooltip: "#404757", tooltipForeground: "#f0f2f7", tooltipTag: "#525b6e", tooltipTagForeground: "#d4dae4",
  syntax: {
    keyword: "#d48ee6", string: "#a6cf89", stringSpecial: "#6dc4cf", value: "#dfa977", constant: "#dfa977",
    type: "#edd08f", function: "#78bcf5", property: "#f28c95", parameter: "#e4e7ec", tag: "#f28c95",
    comment: "#aab2c0", punctuation: "#c6cdd8", meta: "#d48ee6",
  },
});

export const mintObsidianDim = fullTheme({
  dark: true, dim: true, ink: [230, 241, 251], brandRgb: [108, 232, 206],
  background: "#212634", backgroundAlt: "rgba(26, 30, 41, 0.78)", backgroundWinAlt: "#1a1e29",
  header: "#212634", sidebar: "#1a1e29", card: "#2b3142", popover: "#343b50", menu: "#343b50",
  foreground: "#e8f2fc", foregroundSubtle: "#b8bfd9", foregroundSubtlest: "#a6aec9", foregroundInverse: "#1a1e29",
  brand: "#6ee8ce", iconBlue: "#99e2ff", accent: "#224a48", primary: "#6ee8ce", primaryForeground: "#08221d",
  secondary: "#32394d", ring: "#6ee8ce",
  success: "#7ae6bd", successForeground: "#082218", warning: "#fffbc9", warningForeground: "#242004",
  destructive: "#f78fad", destructiveForeground: "#260811",
  idleTask: "#c2c2fa", idleTaskSurface: "#303359", confirmationSurface: "#1e4238", confirmationForeground: "#9ef2d2",
  findHighlight: "#574a1e", findHighlightActive: "#ebd070",
  terminalBg: "#1a1e29", terminalFg: "#e8f2fc", terminalCursor: "#6ee8ce",
  ansi: ["#373e54", "#f78fad", "#6ee8ce", "#fffbc9", "#99e2ff", "#dac2fa", "#badfff", "#d1daf0", "#767f9e", "#ffaec6", "#99f5e0", "#fffde0", "#bdeeff", "#e8d6fc", "#d8ecff", "#f7fbff"],
  menuHover: "#3e4661", cardSelected: "#343b50", tooltip: "#3b435c", tooltipForeground: "#f2f8ff", tooltipTag: "#4c5675", tooltipTagForeground: "#d2dcf0",
  syntax: {
    keyword: "#badfff", string: "#6ee8ce", stringSpecial: "#99e2ff", value: "#6ee8ce", constant: "#badfff",
    type: "#badfff", function: "#99e2ff", property: "#e8f2fc", parameter: "#d1daf0", tag: "#6ee8ce",
    comment: "#a6aec9", punctuation: "#bcc3dc", meta: "#fffbc9",
  },
});

export const charcoalApricotDim = fullTheme({
  dark: true, dim: true, ink: [242, 240, 236], brandRgb: [255, 206, 166],
  background: "#222222", backgroundAlt: "rgba(27, 27, 27, 0.78)", backgroundWinAlt: "#1b1b1b",
  header: "#222222", sidebar: "#1b1b1b", card: "#2c2c2c", popover: "#353535", menu: "#353535",
  foreground: "#f2f0ec", foregroundSubtle: "#c2beb8", foregroundSubtlest: "#b0aca6", foregroundInverse: "#1b1b1b",
  brand: "#ffcea6", iconBlue: "#a8ffe8", accent: "#473728", primary: "#ffcea6", primaryForeground: "#1f1306",
  secondary: "#343434", ring: "#ffcea6",
  success: "#94f7dc", successForeground: "#08221a", warning: "#ffd899", warningForeground: "#221602",
  destructive: "#ff9494", destructiveForeground: "#240808",
  idleTask: "#dcc2ff", idleTaskSurface: "#362d4c", confirmationSurface: "#204037", confirmationForeground: "#b2fce7",
  findHighlight: "#57411a", findHighlightActive: "#ebb062",
  terminalBg: "#1b1b1b", terminalFg: "#f2f0ec", terminalCursor: "#ffcea6",
  ansi: ["#3d3d3d", "#ff9494", "#a8ffe8", "#ffcea6", "#a0d4ed", "#dcc2ff", "#a8ffe8", "#d8d5d0", "#82807c", "#ffb2b2", "#c8fff0", "#ffe0c7", "#c0e4f5", "#ebd9ff", "#c8fff0", "#ffffff"],
  menuHover: "#404040", cardSelected: "#353535", tooltip: "#3d3d3d", tooltipForeground: "#f7f5f2", tooltipTag: "#4f4f4f", tooltipTagForeground: "#dedbd6",
  syntax: {
    keyword: "#c2beb8", string: "#a8ffe8", stringSpecial: "#a8ffe8", value: "#ffcea6", constant: "#ffcea6",
    type: "#ffcea6", function: "#ffcea6", property: "#f2f0ec", parameter: "#dedbd6", tag: "#ffcea6",
    comment: "#b0aca6", punctuation: "#c7c3bd", meta: "#a8ffe8",
  },
});

export const inkyPaperDim = fullTheme({
  dark: true, dim: true, ink: [228, 224, 213], brandRgb: [86, 206, 195],
  background: "#252422", backgroundAlt: "rgba(30, 29, 27, 0.78)", backgroundWinAlt: "#1e1d1b",
  header: "#252422", sidebar: "#1e1d1b", card: "#302e2b", popover: "#393733", menu: "#393733",
  foreground: "#ebe7dc", foregroundSubtle: "#c4c0b5", foregroundSubtlest: "#b2aea3", foregroundInverse: "#1e1d1b",
  brand: "#62cfc5", iconBlue: "#7eb6f0", accent: "#234744", primary: "#62cfc5", primaryForeground: "#06221f",
  secondary: "#383632", ring: "#62cfc5",
  success: "#add162", successForeground: "#142004", warning: "#ebc054", warningForeground: "#221802",
  destructive: "#f08c82", destructiveForeground: "#240806",
  idleTask: "#c2adeb", idleTaskSurface: "#36304f", confirmationSurface: "#2c3d20", confirmationForeground: "#c4e37f",
  findHighlight: "#574412", findHighlightActive: "#e3b03e",
  terminalBg: "#1e1d1b", terminalFg: "#ebe7dc", terminalCursor: "#62cfc5",
  ansi: ["#403e3a", "#f08c82", "#add162", "#ebc054", "#7eb6f0", "#eb96bf", "#62cfc5", "#d8d4c8", "#85827a", "#ffaaa1", "#c4e37f", "#f7d47c", "#a3cdf7", "#f5b4d4", "#8ce6de", "#f9f6ee"],
  menuHover: "#45423e", cardSelected: "#393733", tooltip: "#42403b", tooltipForeground: "#f5f2e9", tooltipTag: "#54514b", tooltipTagForeground: "#dcd8cd",
  syntax: {
    keyword: "#add162", string: "#62cfc5", stringSpecial: "#eb96bf", value: "#c2adeb", constant: "#c2adeb",
    type: "#ebc054", function: "#f0ad69", property: "#7eb6f0", parameter: "#ebe7dc", tag: "#7eb6f0",
    comment: "#b2aea3", punctuation: "#ccc8bd", meta: "#f08c82",
  },
});

export const waveIndigoDim = fullTheme({
  dark: true, dim: true, ink: [226, 221, 196], brandRgb: [142, 172, 228],
  background: "#242430", backgroundAlt: "rgba(29, 29, 39, 0.78)", backgroundWinAlt: "#1d1d27",
  header: "#242430", sidebar: "#1d1d27", card: "#2e2e3d", popover: "#37374a", menu: "#37374a",
  foreground: "#eae5cc", foregroundSubtle: "#c4bfa9", foregroundSubtlest: "#b2ad98", foregroundInverse: "#1d1d27",
  brand: "#94b0e6", iconBlue: "#90c2d6", accent: "#313a57", primary: "#94b0e6", primaryForeground: "#101626",
  secondary: "#363647", ring: "#94b0e6",
  success: "#a8c97e", successForeground: "#141f09", warning: "#edd096", warningForeground: "#221904",
  destructive: "#f28c95", destructiveForeground: "#24080b",
  idleTask: "#bfa9e3", idleTaskSurface: "#383254", confirmationSurface: "#293b24", confirmationForeground: "#bede97",
  findHighlight: "#574922", findHighlightActive: "#e3b270",
  terminalBg: "#1d1d27", terminalFg: "#eae5cc", terminalCursor: "#94b0e6",
  ansi: ["#404054", "#f28c95", "#a8c97e", "#edd096", "#94b0e6", "#bfa9e3", "#90c2d6", "#d9d3bc", "#808099", "#ffaab2", "#c0df9a", "#f7e0b2", "#b2c8f5", "#d4c2f2", "#b0dae8", "#f7f2dc"],
  menuHover: "#424259", cardSelected: "#37374a", tooltip: "#3f3f54", tooltipForeground: "#f4efda", tooltipTag: "#50506b", tooltipTagForeground: "#dcd7c0",
  syntax: {
    keyword: "#bfa9e3", string: "#a8c97e", stringSpecial: "#edd096", value: "#e0a4c4", constant: "#ffb07d",
    type: "#8eb8b0", function: "#94b0e6", property: "#edd096", parameter: "#d0c4e3", tag: "#f28c95",
    comment: "#b0ae9e", punctuation: "#c9c4b4", meta: "#ffb07d",
  },
});
