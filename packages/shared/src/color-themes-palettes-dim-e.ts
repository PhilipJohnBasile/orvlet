// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Built-in Dim theme palettes, part 5 (specs/themes.md): Tokyo Ink, Nordic Frost, Retro Groove,
// Velvet Rose, Pastel Mocha, Moss Paper, Mirage Gold, Vampire Plum.
import { fullTheme } from "./color-themes-builder.js";

export const tokyoInkDim = fullTheme({
  dark: true, dim: true, ink: [204, 214, 248], brandRgb: [132, 174, 255],
  background: "#232738", backgroundAlt: "rgba(28, 32, 46, 0.78)", backgroundWinAlt: "#1c202e",
  header: "#232738", sidebar: "#1c202e", card: "#2c3146", popover: "#343a52", menu: "#343a52",
  foreground: "#d4ddfc", foregroundSubtle: "#b2bce0", foregroundSubtlest: "#a2add4", foregroundInverse: "#1c202e",
  brand: "#8eb2ff", iconBlue: "#8ad6ff", accent: "#314068", primary: "#8eb2ff", primaryForeground: "#101628",
  secondary: "#333950", ring: "#8eb2ff",
  success: "#82e3d4", successForeground: "#09211d", warning: "#ebc07a", warningForeground: "#221704",
  destructive: "#ff8ca3", destructiveForeground: "#26080f",
  idleTask: "#c8acfa", idleTaskSurface: "#352e59", confirmationSurface: "#223d3a", confirmationForeground: "#9ef0e3",
  findHighlight: "#59461a", findHighlightActive: "#e8b96a",
  terminalBg: "#1c202e", terminalFg: "#d4ddfc", terminalCursor: "#8eb2ff",
  ansi: ["#3c435e", "#ff8ca3", "#add97c", "#ebc07a", "#8eb2ff", "#c8acfa", "#8ad6ff", "#c2cae8", "#747fa8", "#ffa8ba", "#c7eb9c", "#fad69c", "#adc8ff", "#dcc7ff", "#b0e4ff", "#eef2ff"],
  menuHover: "#3f4663", cardSelected: "#343a52", tooltip: "#3b425e", tooltipForeground: "#edf1ff", tooltipTag: "#4a5375", tooltipTagForeground: "#cbd4f2",
  syntax: {
    keyword: "#c8acfa", string: "#add97c", stringSpecial: "#96e0ff", value: "#ffad78", constant: "#ff8ca3",
    type: "#5cd4ea", function: "#8eb2ff", property: "#82e3d4", parameter: "#ebc07a", tag: "#ff8ca3",
    comment: "#a6b1d6", punctuation: "#c2cae6", meta: "#c8acfa",
  },
});

export const nordicFrostDim = fullTheme({
  dark: true, dim: true, ink: [232, 236, 243], brandRgb: [148, 202, 218],
  background: "#262c36", backgroundAlt: "rgba(31, 36, 45, 0.78)", backgroundWinAlt: "#1f242d",
  header: "#262c36", sidebar: "#1f242d", card: "#2f3643", popover: "#38404f", menu: "#38404f",
  foreground: "#eef1f6", foregroundSubtle: "#c2ccdc", foregroundSubtlest: "#b1bccf", foregroundInverse: "#1f242d",
  brand: "#94cadb", iconBlue: "#93b3d6", accent: "#324756", primary: "#94cadb", primaryForeground: "#121f26",
  secondary: "#363e4d", ring: "#94cadb",
  success: "#b0cc99", successForeground: "#16210f", warning: "#f2d499", warningForeground: "#241b06",
  destructive: "#fa9aa4", destructiveForeground: "#260b0e",
  idleTask: "#cfaecf", idleTaskSurface: "#3d3347", confirmationSurface: "#2b3f2f", confirmationForeground: "#c6e0b0",
  findHighlight: "#594b22", findHighlightActive: "#e3bc68",
  terminalBg: "#1f242d", terminalFg: "#eef1f6", terminalCursor: "#94cadb",
  ansi: ["#434c5e", "#f08c97", "#b0cc99", "#f2d499", "#93b3d6", "#cfaecf", "#94cadb", "#e0e5ee", "#7e8ca6", "#ffa8b2", "#c8e0b4", "#fae3b4", "#b0ccf0", "#e3c8e3", "#b2e0ed", "#f7f9fc"],
  menuHover: "#434c5e", cardSelected: "#38404f", tooltip: "#3f4859", tooltipForeground: "#f4f6fa", tooltipTag: "#4f596e", tooltipTagForeground: "#d5dce8",
  syntax: {
    keyword: "#93b3d6", string: "#b0cc99", stringSpecial: "#f2d499", value: "#cfaecf", constant: "#e09c84",
    type: "#9bcac9", function: "#94cadb", property: "#9bcac9", parameter: "#e0e5ee", tag: "#93b3d6",
    comment: "#b0bccf", punctuation: "#cfd6e4", meta: "#e09c84",
  },
});

export const retroGrooveDim = fullTheme({
  dark: true, dim: true, ink: [238, 224, 186], brandRgb: [252, 198, 66],
  background: "#262624", backgroundAlt: "rgba(31, 31, 29, 0.78)", backgroundWinAlt: "#1f1f1d",
  header: "#262624", sidebar: "#1f1f1d", card: "#312f2c", popover: "#3a3834", menu: "#3a3834",
  foreground: "#f0e2bd", foregroundSubtle: "#ccc0a3", foregroundSubtlest: "#bbb094", foregroundInverse: "#1f1f1d",
  brand: "#fcc642", iconBlue: "#96b8ab", accent: "#4d4121", primary: "#fcc642", primaryForeground: "#1f1804",
  secondary: "#3b3834", ring: "#fcc642",
  success: "#c4c73e", successForeground: "#191a04", warning: "#ff9538", warningForeground: "#241102",
  destructive: "#ff8c82", destructiveForeground: "#260806",
  idleTask: "#de97ab", idleTaskSurface: "#453039", confirmationSurface: "#32381e", confirmationForeground: "#d8db63",
  findHighlight: "#5e4816", findHighlightActive: "#e3a62b",
  terminalBg: "#1f1f1d", terminalFg: "#f0e2bd", terminalCursor: "#fcc642",
  ansi: ["#474340", "#ff8c82", "#c4c73e", "#fcc642", "#96b8ab", "#de97ab", "#9ecc8d", "#dfd0b0", "#8c7f72", "#ffaaa3", "#d8db63", "#ffd878", "#b4d4c8", "#f0b4c6", "#bae0ac", "#fbf1c7"],
  menuHover: "#45423d", cardSelected: "#3a3834", tooltip: "#423e39", tooltipForeground: "#f7ecd0", tooltipTag: "#544f49", tooltipTagForeground: "#e3d6b8",
  syntax: {
    keyword: "#ff8c82", string: "#c4c73e", stringSpecial: "#ff9538", value: "#de97ab", constant: "#de97ab",
    type: "#fcc642", function: "#9ecc8d", property: "#96b8ab", parameter: "#f0e2bd", tag: "#ff9538",
    comment: "#bab098", punctuation: "#d4c7a8", meta: "#9ecc8d",
  },
});

export const velvetRoseDim = fullTheme({
  dark: true, dim: true, ink: [228, 226, 247], brandRgb: [238, 194, 192],
  background: "#222033", backgroundAlt: "rgba(27, 25, 41, 0.78)", backgroundWinAlt: "#1b1929",
  header: "#222033", sidebar: "#1b1929", card: "#2c2a42", popover: "#35324f", menu: "#35324f",
  foreground: "#eae8fa", foregroundSubtle: "#c2bedb", foregroundSubtlest: "#b1adcc", foregroundInverse: "#1b1929",
  brand: "#eec2c0", iconBlue: "#a8d8e0", accent: "#4a3644", primary: "#eec2c0", primaryForeground: "#22141a",
  secondary: "#35324d", ring: "#eec2c0",
  success: "#a8d8e0", successForeground: "#0d2226", warning: "#f8ca88", warningForeground: "#241704",
  destructive: "#fa94ac", destructiveForeground: "#260811",
  idleTask: "#ceb5ed", idleTaskSurface: "#382f52", confirmationSurface: "#263d42", confirmationForeground: "#bee8f0",
  findHighlight: "#59441e", findHighlightActive: "#ebb35e",
  terminalBg: "#1b1929", terminalFg: "#eae8fa", terminalCursor: "#eec2c0",
  ansi: ["#3d3954", "#fa94ac", "#a8d8e0", "#f8ca88", "#82c2d9", "#ceb5ed", "#eec2c0", "#d6d3eb", "#807b9c", "#ffb2c4", "#c6ebf2", "#ffdfa8", "#a4d8eb", "#e2d0fa", "#fad8d6", "#f7f6fc"],
  menuHover: "#403c5e", cardSelected: "#35324f", tooltip: "#3c3857", tooltipForeground: "#f4f2fc", tooltipTag: "#4d4870", tooltipTagForeground: "#dbd7f0",
  syntax: {
    keyword: "#82c2d9", string: "#f8ca88", stringSpecial: "#eec2c0", value: "#f8ca88", constant: "#fa94ac",
    type: "#a8d8e0", function: "#eec2c0", property: "#a8d8e0", parameter: "#ceb5ed", tag: "#a8d8e0",
    comment: "#b1adcc", punctuation: "#c9c5e0", meta: "#ceb5ed",
  },
});

export const pastelMochaDim = fullTheme({
  dark: true, dim: true, ink: [212, 220, 246], brandRgb: [208, 174, 248],
  background: "#252836", backgroundAlt: "rgba(30, 32, 44, 0.78)", backgroundWinAlt: "#1e202c",
  header: "#252836", sidebar: "#1e202c", card: "#2f3344", popover: "#383c50", menu: "#383c50",
  foreground: "#dce3fa", foregroundSubtle: "#b8c0da", foregroundSubtlest: "#a8b0cc", foregroundInverse: "#1e202c",
  brand: "#d2b0fa", iconBlue: "#99c0fc", accent: "#403559", primary: "#d2b0fa", primaryForeground: "#1a1329",
  secondary: "#383c4f", ring: "#d2b0fa",
  success: "#b2e8ad", successForeground: "#0f220f", warning: "#fae6b8", warningForeground: "#241d06",
  destructive: "#fa98b4", destructiveForeground: "#260812",
  idleTask: "#c2cbff", idleTaskSurface: "#323559", confirmationSurface: "#263d2b", confirmationForeground: "#c6f2c2",
  findHighlight: "#59481e", findHighlightActive: "#fabd94",
  terminalBg: "#1e202c", terminalFg: "#dce3fa", terminalCursor: "#d2b0fa",
  ansi: ["#404459", "#fa98b4", "#b2e8ad", "#fae6b8", "#99c0fc", "#d2b0fa", "#a3e8dc", "#c7cfe8", "#7e85a3", "#ffb2c8", "#ccf5c8", "#fff2d4", "#b8d4ff", "#e4ccff", "#c0f5ec", "#f2f5ff"],
  menuHover: "#434861", cardSelected: "#383c50", tooltip: "#3f445c", tooltipForeground: "#eef2ff", tooltipTag: "#515773", tooltipTagForeground: "#d2d9f0",
  syntax: {
    keyword: "#d2b0fa", string: "#b2e8ad", stringSpecial: "#f7cceb", value: "#fabd94", constant: "#fabd94",
    type: "#fae6b8", function: "#99c0fc", property: "#a3e8dc", parameter: "#f2aeb9", tag: "#99c0fc",
    comment: "#aab2cc", punctuation: "#c7cfe6", meta: "#f7cceb",
  },
});

export const mossPaperDim = fullTheme({
  dark: true, dim: true, ink: [222, 212, 189], brandRgb: [176, 200, 140],
  background: "#262e32", backgroundAlt: "rgba(31, 37, 40, 0.78)", backgroundWinAlt: "#1f2528",
  header: "#262e32", sidebar: "#1f2528", card: "#303a3f", popover: "#39444a", menu: "#39444a",
  foreground: "#e4dcc7", foregroundSubtle: "#c8c2b0", foregroundSubtlest: "#beb8a6", foregroundInverse: "#1f2528",
  brand: "#b2ca8d", iconBlue: "#8ec7bf", accent: "#394738", primary: "#b2ca8d", primaryForeground: "#16200e",
  secondary: "#394348", ring: "#b2ca8d",
  success: "#92cca0", successForeground: "#0f2114", warning: "#e3c68d", warningForeground: "#221906",
  destructive: "#ff9ca0", destructiveForeground: "#260b0b",
  idleTask: "#dfa7c2", idleTaskSurface: "#423340", confirmationSurface: "#2b4232", confirmationForeground: "#aedeb9",
  findHighlight: "#574a22", findHighlightActive: "#deb260",
  terminalBg: "#1f2528", terminalFg: "#e4dcc7", terminalCursor: "#b2ca8d",
  ansi: ["#424f55", "#f08e90", "#b2ca8d", "#e3c68d", "#8ec7bf", "#dfa7c2", "#92cca0", "#dbd1ba", "#879185", "#ffa8aa", "#c8deaa", "#f0daa8", "#aedcd6", "#f0c0d8", "#b0e0bc", "#f5efe0"],
  menuHover: "#445158", cardSelected: "#39444a", tooltip: "#404d54", tooltipForeground: "#f0e8d5", tooltipTag: "#516169", tooltipTagForeground: "#d6ceb8",
  syntax: {
    keyword: "#f08e90", string: "#b2ca8d", stringSpecial: "#92cca0", value: "#dfa7c2", constant: "#dfa7c2",
    type: "#e3c68d", function: "#b2ca8d", property: "#8ec7bf", parameter: "#dbd1ba", tag: "#f0a686",
    comment: "#aeb8a6", punctuation: "#c9c2b0", meta: "#f0a686",
  },
});

export const mirageGoldDim = fullTheme({
  dark: true, dim: true, ink: [214, 218, 226], brandRgb: [255, 196, 102],
  background: "#1f2430", backgroundAlt: "rgba(25, 29, 39, 0.78)", backgroundWinAlt: "#191d27",
  header: "#1f2430", sidebar: "#191d27", card: "#292f3e", popover: "#32394b", menu: "#32394b",
  foreground: "#e4e7ee", foregroundSubtle: "#b8c0cf", foregroundSubtlest: "#a6afbf", foregroundInverse: "#191d27",
  brand: "#ffc466", iconBlue: "#73ceff", accent: "#423522", primary: "#ffc466", primaryForeground: "#1f1402",
  secondary: "#31384a", ring: "#ffc466",
  success: "#b8e066", successForeground: "#142004", warning: "#f7cd6e", warningForeground: "#221704",
  destructive: "#fa868c", destructiveForeground: "#260709",
  idleTask: "#dab5ff", idleTaskSurface: "#342a4c", confirmationSurface: "#263a1e", confirmationForeground: "#ccf084",
  findHighlight: "#574214", findHighlightActive: "#f0ae42",
  terminalBg: "#191d27", terminalFg: "#e4e7ee", terminalCursor: "#ffc466",
  ansi: ["#373f52", "#fa868c", "#b8e066", "#ffc466", "#73ceff", "#dab5ff", "#a3ecd4", "#cdd2dc", "#788296", "#ffa4a9", "#ccf084", "#ffd694", "#9ee0ff", "#e8cfff", "#c2f5e4", "#f5f7fa"],
  menuHover: "#3c4459", cardSelected: "#32394b", tooltip: "#394154", tooltipForeground: "#f0f2f7", tooltipTag: "#4a546d", tooltipTagForeground: "#d2d8e4",
  syntax: {
    keyword: "#ffa259", string: "#b8e066", stringSpecial: "#a3ecd4", value: "#dab5ff", constant: "#dab5ff",
    type: "#73ceff", function: "#ffc466", property: "#a3ecd4", parameter: "#dab5ff", tag: "#73ceff",
    comment: "#a3adbf", punctuation: "#c2c9d6", meta: "#f0c266",
  },
});

export const vampirePlumDim = fullTheme({
  dark: true, dim: true, ink: [248, 248, 244], brandRgb: [198, 160, 250],
  background: "#262836", backgroundAlt: "rgba(31, 33, 44, 0.78)", backgroundWinAlt: "#1f212c",
  header: "#262836", sidebar: "#1f212c", card: "#313445", popover: "#3a3d52", menu: "#3a3d52",
  foreground: "#f5f5f0", foregroundSubtle: "#c6c8dc", foregroundSubtlest: "#b4b7cf", foregroundInverse: "#1f212c",
  brand: "#c6a0fa", iconBlue: "#99edfe", accent: "#42345e", primary: "#c6a0fa", primaryForeground: "#171026",
  secondary: "#3a3d50", ring: "#c6a0fa",
  success: "#68fa8d", successForeground: "#082410", warning: "#ffc480", warningForeground: "#241504",
  destructive: "#ff95a2", destructiveForeground: "#26070b",
  idleTask: "#ff8fd1", idleTaskSurface: "#4a2c44", confirmationSurface: "#20402a", confirmationForeground: "#94fcb0",
  findHighlight: "#5e4c1a", findHighlightActive: "#f2fa99",
  terminalBg: "#1f212c", terminalFg: "#f5f5f0", terminalCursor: "#c6a0fa",
  ansi: ["#424559", "#ff8c99", "#68fa8d", "#f2fa99", "#c6a0fa", "#ff8fd1", "#99edfe", "#dedee6", "#7e83a3", "#ffaab4", "#94fcb0", "#f8fcba", "#dac0ff", "#ffb0de", "#baf4ff", "#ffffff"],
  menuHover: "#454961", cardSelected: "#3a3d52", tooltip: "#41455c", tooltipForeground: "#f8f8f4", tooltipTag: "#535875", tooltipTagForeground: "#dedee8",
  syntax: {
    keyword: "#ff8fd1", string: "#f2fa99", stringSpecial: "#ff8c99", value: "#c6a0fa", constant: "#c6a0fa",
    type: "#99edfe", function: "#68fa8d", property: "#99edfe", parameter: "#ffc480", tag: "#ff8fd1",
    comment: "#b0b6d4", punctuation: "#d6d8e6", meta: "#c6a0fa",
  },
});
