// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Built-in theme palettes, part 7 (specs/themes.md): Tokyo Ink, Nordic Frost, Retro Groove, Velvet Rose.
// Curated developer palettes inspired by standout VS Code showcase color moods, with calibrated syntax tokens.
import { fullTheme } from "./color-themes-builder.js";

// Tokyo Ink: Stormy indigo night, misty day-indigo paper, sapphire accents, and crisp lantern syntax.
export const tokyoInkLight = fullTheme({
  dark: false, ink: [29, 36, 62], brandRgb: [46, 92, 184],
  background: "#ebedf5", backgroundAlt: "rgba(222, 226, 239, 0.74)", backgroundWinAlt: "#e3e6f0",
  header: "#ebedf5", sidebar: "#dde1ee", card: "#fbfcff", popover: "#ffffff", menu: "#ffffff",
  foreground: "#1d243e", foregroundSubtle: "#485174", foregroundSubtlest: "#525b7e", foregroundInverse: "#fbfcff",
  brand: "#2e5cb8", iconBlue: "#1e66b8", accent: "#dbe4fb", primary: "#2e5cb8", primaryForeground: "#ffffff",
  secondary: "#dde1ee", ring: "#264fa3",
  success: "#1c6e44", successForeground: "#ffffff", warning: "#8f5100", warningForeground: "#ffffff",
  destructive: "#b82344", destructiveForeground: "#ffffff",
  idleTask: "#6a3ec4", idleTaskSurface: "#ece7fb", confirmationSurface: "#dff2e7", confirmationForeground: "#1c6e44",
  findHighlight: "#faefc8", findHighlightActive: "#ebb340",
  terminalBg: "#f2f4fa", terminalFg: "#1d243e", terminalCursor: "#2e5cb8",
  ansi: ["#343b58", "#b82344", "#1c6e44", "#8f5100", "#2e5cb8", "#7841b8", "#0c6f7e", "#878ea8", "#5c6482", "#d43b5c", "#268f59", "#b36c08", "#4273d4", "#925bd4", "#1492a6", "#161b30"],
  tooltip: "#1d243e", tooltipForeground: "#f2f4fa", tooltipTag: "#2e3759", tooltipTagForeground: "#d5dcf0",
  syntax: {
    keyword: "#7841b8", string: "#2e6b32", stringSpecial: "#0c6f7e", value: "#9c4b00", constant: "#a63858",
    type: "#0c6f7e", function: "#2e5cb8", property: "#1d6e60", parameter: "#6e4b16", tag: "#b82344",
    comment: "#545d80", punctuation: "#3e476b", meta: "#6a3ec4",
  },
});

export const tokyoInkDark = fullTheme({
  dark: true, ink: [192, 202, 245], brandRgb: [122, 162, 247],
  background: "#161822", backgroundAlt: "rgba(15, 17, 24, 0.78)", backgroundWinAlt: "#0f1118",
  header: "#161822", sidebar: "#0f1118", card: "#1f2335", popover: "#262b40", menu: "#262b40",
  foreground: "#c8d3f5", foregroundSubtle: "#9aa5ce", foregroundSubtlest: "#8994bd", foregroundInverse: "#0f1118",
  brand: "#7aa2f7", iconBlue: "#7dcfff", accent: "#253152", primary: "#7aa2f7", primaryForeground: "#0d1222",
  secondary: "#24283b", ring: "#7aa2f7",
  success: "#73daca", successForeground: "#071c19", warning: "#e0af68", warningForeground: "#1c1304",
  destructive: "#f7768e", destructiveForeground: "#22060c",
  idleTask: "#bb9af7", idleTaskSurface: "#282247", confirmationSurface: "#17312e", confirmationForeground: "#8ee8db",
  findHighlight: "#473714", findHighlightActive: "#e0af68",
  terminalBg: "#0f1118", terminalFg: "#c8d3f5", terminalCursor: "#7aa2f7",
  ansi: ["#292e42", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6", "#565f89", "#ff94a8", "#b9e889", "#f5ca8a", "#9cbcff", "#d1b8ff", "#a4e0ff", "#e2e8ff"],
  tooltip: "#2b314a", tooltipForeground: "#e6ecff", tooltipTag: "#38405e", tooltipTagForeground: "#c0caf5",
  syntax: {
    keyword: "#bb9af7", string: "#9ece6a", stringSpecial: "#89ddff", value: "#ff9e64", constant: "#f7768e",
    type: "#2ac3de", function: "#7aa2f7", property: "#73daca", parameter: "#e0af68", tag: "#f7768e",
    comment: "#8b96bf", punctuation: "#9aa5ce", meta: "#bb9af7",
  },
});

// Nordic Frost: Polar slate, snow-storm paper, glacial frost-cyan accents, and matte aurora syntax.
export const nordicFrostLight = fullTheme({
  dark: false, ink: [46, 52, 64], brandRgb: [42, 103, 120],
  background: "#eef1f6", backgroundAlt: "rgba(226, 232, 240, 0.74)", backgroundWinAlt: "#e5eaf1",
  header: "#eef1f6", sidebar: "#e1e6ef", card: "#fbfcfe", popover: "#ffffff", menu: "#ffffff",
  foreground: "#232934", foregroundSubtle: "#485263", foregroundSubtlest: "#525c6e", foregroundInverse: "#fbfcfe",
  brand: "#2a6778", iconBlue: "#2d5c8f", accent: "#d8eaf0", primary: "#2a6778", primaryForeground: "#ffffff",
  secondary: "#e1e6ef", ring: "#235a69",
  success: "#2e6b3f", successForeground: "#ffffff", warning: "#8f5306", warningForeground: "#ffffff",
  destructive: "#b0323e", destructiveForeground: "#ffffff",
  idleTask: "#76498a", idleTaskSurface: "#f0e8f4", confirmationSurface: "#e0f0e4", confirmationForeground: "#2e6b3f",
  findHighlight: "#f7eccb", findHighlightActive: "#e6b44c",
  terminalBg: "#f4f6fa", terminalFg: "#232934", terminalCursor: "#2a6778",
  ansi: ["#3b4252", "#b0323e", "#2e6b3f", "#8f5306", "#2d5c8f", "#7d4a7d", "#2a6778", "#8c96a6", "#616c80", "#c94652", "#3f8753", "#b0721a", "#4374ab", "#996099", "#388499", "#1d222b"],
  tooltip: "#232934", tooltipForeground: "#eef1f6", tooltipTag: "#363e4d", tooltipTagForeground: "#d4dce8",
  syntax: {
    keyword: "#2d5c8f", string: "#386b3a", stringSpecial: "#2a6778", value: "#854878", constant: "#a14928",
    type: "#216b6e", function: "#2a6778", property: "#365f82", parameter: "#44536b", tag: "#b0323e",
    comment: "#525e70", punctuation: "#3e4859", meta: "#7d4a7d",
  },
});

export const nordicFrostDark = fullTheme({
  dark: true, ink: [229, 233, 240], brandRgb: [136, 192, 208],
  background: "#1c2028", backgroundAlt: "rgba(21, 24, 30, 0.78)", backgroundWinAlt: "#15181e",
  header: "#1c2028", sidebar: "#15181e", card: "#242934", popover: "#2c3240", menu: "#2c3240",
  foreground: "#eceff4", foregroundSubtle: "#b4bfd1", foregroundSubtlest: "#9faac0", foregroundInverse: "#15181e",
  brand: "#88c0d0", iconBlue: "#81a1c1", accent: "#283945", primary: "#88c0d0", primaryForeground: "#121e24",
  secondary: "#2a303d", ring: "#88c0d0",
  success: "#a3be8c", successForeground: "#141d0e", warning: "#ebcb8b", warningForeground: "#211906",
  destructive: "#ec8792", destructiveForeground: "#220a0d",
  idleTask: "#c29ec4", idleTaskSurface: "#312838", confirmationSurface: "#223324", confirmationForeground: "#b8d69e",
  findHighlight: "#473b1a", findHighlightActive: "#d9b05b",
  terminalBg: "#15181e", terminalFg: "#eceff4", terminalCursor: "#88c0d0",
  ansi: ["#3b4252", "#e07a85", "#a3be8c", "#ebcb8b", "#81a1c1", "#c29ec4", "#88c0d0", "#d8dee9", "#69758c", "#f296a0", "#bdd6a6", "#f5dca8", "#9ebce0", "#d9b8db", "#a8d8e6", "#f7f9fc"],
  tooltip: "#323947", tooltipForeground: "#f2f5fa", tooltipTag: "#414a5c", tooltipTagForeground: "#d0d8e6",
  syntax: {
    keyword: "#81a1c1", string: "#a3be8c", stringSpecial: "#ebcb8b", value: "#c29ec4", constant: "#d08770",
    type: "#8fbcbb", function: "#88c0d0", property: "#8fbcbb", parameter: "#d8dee9", tag: "#81a1c1",
    comment: "#99a6bd", punctuation: "#c5cedd", meta: "#d08770",
  },
});

// Retro Groove: Warm retro parchment, toasted olive-charcoal, and burnished ochre-olive syntax.
export const retroGrooveLight = fullTheme({
  dark: false, ink: [60, 56, 54], brandRgb: [158, 92, 6],
  background: "#f6eedb", backgroundAlt: "rgba(235, 224, 198, 0.74)", backgroundWinAlt: "#efe5cc",
  header: "#f6eedb", sidebar: "#e9dec3", card: "#fdf8ec", popover: "#fffcf5", menu: "#fffcf5",
  foreground: "#2e2a28", foregroundSubtle: "#5c534a", foregroundSubtlest: "#655b51", foregroundInverse: "#fdf8ec",
  brand: "#945404", iconBlue: "#1d5d73", accent: "#f2e1b8", primary: "#8c4e04", primaryForeground: "#fffcf5",
  secondary: "#e9dec3", ring: "#824803",
  success: "#476911", successForeground: "#ffffff", warning: "#964602", warningForeground: "#ffffff",
  destructive: "#ad221c", destructiveForeground: "#ffffff",
  idleTask: "#7e3b64", idleTaskSurface: "#f4e6ef", confirmationSurface: "#e7efd8", confirmationForeground: "#476911",
  findHighlight: "#f7e6b2", findHighlightActive: "#e3a62b",
  terminalBg: "#faf3e3", terminalFg: "#2e2a28", terminalCursor: "#945404",
  ansi: ["#3c3836", "#ad221c", "#476911", "#945404", "#1d5d73", "#823b66", "#276b4c", "#928374", "#665c54", "#c9342c", "#5d8718", "#b36c08", "#2d7891", "#9e4f7e", "#358761", "#24201e"],
  tooltip: "#2e2a28", tooltipForeground: "#f7f0df", tooltipTag: "#47413d", tooltipTagForeground: "#e3d6bc",
  syntax: {
    keyword: "#ad221c", string: "#4d6b10", stringSpecial: "#964602", value: "#823b66", constant: "#823b66",
    type: "#945404", function: "#276b4c", property: "#1d5d73", parameter: "#3c3836", tag: "#964602",
    comment: "#665b50", punctuation: "#504842", meta: "#276b4c",
  },
});

export const retroGrooveDark = fullTheme({
  dark: true, ink: [235, 219, 178], brandRgb: [250, 189, 47],
  background: "#1c1e1e", backgroundAlt: "rgba(21, 23, 23, 0.78)", backgroundWinAlt: "#141616",
  header: "#1c1e1e", sidebar: "#141616", card: "#272624", popover: "#312f2c", menu: "#312f2c",
  foreground: "#ebdbb2", foregroundSubtle: "#c2b395", foregroundSubtlest: "#ada086", foregroundInverse: "#141616",
  brand: "#fabd2f", iconBlue: "#83a598", accent: "#42371b", primary: "#fabd2f", primaryForeground: "#1c1604",
  secondary: "#33302c", ring: "#fabd2f",
  success: "#b8bb26", successForeground: "#171804", warning: "#fe8019", warningForeground: "#220f02",
  destructive: "#fb7c72", destructiveForeground: "#240806",
  idleTask: "#d3869b", idleTaskSurface: "#38262e", confirmationSurface: "#282e18", confirmationForeground: "#cfd44c",
  findHighlight: "#4f3d12", findHighlightActive: "#d79921",
  terminalBg: "#141616", terminalFg: "#ebdbb2", terminalCursor: "#fabd2f",
  ansi: ["#3c3836", "#fb7c72", "#b8bb26", "#fabd2f", "#83a598", "#d3869b", "#8ec07c", "#d5c4a1", "#7c6f64", "#ff9e96", "#d2d64f", "#ffd066", "#a4c4b8", "#e8a5b8", "#add99c", "#fbf1c7"],
  tooltip: "#383430", tooltipForeground: "#f7ecd0", tooltipTag: "#4a453f", tooltipTagForeground: "#dfd0b0",
  syntax: {
    keyword: "#fb7c72", string: "#b8bb26", stringSpecial: "#fe8019", value: "#d3869b", constant: "#d3869b",
    type: "#fabd2f", function: "#8ec07c", property: "#83a598", parameter: "#ebdbb2", tag: "#fe8019",
    comment: "#a89984", punctuation: "#c9ba9b", meta: "#8ec07c",
  },
});

// Velvet Rose: Soho dusk iris, warm dawn paper, and muted rosewood-pine syntax.
export const velvetRoseLight = fullTheme({
  dark: false, ink: [87, 82, 121], brandRgb: [158, 62, 74],
  background: "#faf4ed", backgroundAlt: "rgba(242, 233, 225, 0.74)", backgroundWinAlt: "#f4ebe2",
  header: "#faf4ed", sidebar: "#efe5dc", card: "#fffdf9", popover: "#ffffff", menu: "#ffffff",
  foreground: "#342f4d", foregroundSubtle: "#4e4869", foregroundSubtlest: "#5a5478", foregroundInverse: "#fffdf9",
  brand: "#9e3e4a", iconBlue: "#24647d", accent: "#f5e2e0", primary: "#9e3e4a", primaryForeground: "#fffdf9",
  secondary: "#efe5dc", ring: "#8f3440",
  success: "#286966", successForeground: "#ffffff", warning: "#965808", warningForeground: "#ffffff",
  destructive: "#ad2b4c", destructiveForeground: "#ffffff",
  idleTask: "#6e4d94", idleTaskSurface: "#f0eaf7", confirmationSurface: "#e2f0ee", confirmationForeground: "#286966",
  findHighlight: "#faedd0", findHighlightActive: "#e6b05c",
  terminalBg: "#fcf7f1", terminalFg: "#342f4d", terminalCursor: "#9e3e4a",
  hover: "rgba(52, 47, 77, 0.11)",
  ansi: ["#4b4566", "#ad2b4c", "#286966", "#965808", "#24647d", "#744e99", "#376d85", "#968fa8", "#6e688a", "#c94063", "#368783", "#b87418", "#357f9e", "#8f66b5", "#498ba8", "#27233b"],
  tooltip: "#342f4d", tooltipForeground: "#faf4ed", tooltipTag: "#4b456b", tooltipTagForeground: "#e4def0",
  syntax: {
    keyword: "#286983", string: "#965808", stringSpecial: "#9e3e4a", value: "#965808", constant: "#ad2b4c",
    type: "#346c85", function: "#9e3e4a", property: "#286983", parameter: "#744e99", tag: "#346c85",
    comment: "#645e80", punctuation: "#554f70", meta: "#744e99",
  },
});

export const velvetRoseDark = fullTheme({
  dark: true, ink: [224, 222, 244], brandRgb: [235, 188, 186],
  background: "#161420", backgroundAlt: "rgba(16, 14, 24, 0.78)", backgroundWinAlt: "#100e18",
  header: "#161420", sidebar: "#100e18", card: "#211f30", popover: "#29263b", menu: "#29263b",
  foreground: "#e4e2f6", foregroundSubtle: "#b2aec9", foregroundSubtlest: "#9d99b8", foregroundInverse: "#100e18",
  brand: "#ebbcba", iconBlue: "#9ccfd8", accent: "#3d2c38", primary: "#ebbcba", primaryForeground: "#1e1218",
  secondary: "#2a273d", ring: "#ebbcba",
  success: "#9ccfd8", successForeground: "#0c2024", warning: "#f6c177", warningForeground: "#221504",
  destructive: "#f2859f", destructiveForeground: "#240810",
  idleTask: "#c4a7e7", idleTaskSurface: "#2c2440", confirmationSurface: "#1d3136", confirmationForeground: "#b4e2ea",
  findHighlight: "#4a3818", findHighlightActive: "#e6a850",
  terminalBg: "#100e18", terminalFg: "#e4e2f6", terminalCursor: "#ebbcba",
  ansi: ["#312d45", "#f2859f", "#9ccfd8", "#f6c177", "#6fb4cc", "#c4a7e7", "#ebbcba", "#ccc9e0", "#6e6a86", "#ffa6bb", "#bce5ed", "#ffd89e", "#94cde0", "#dbc4f7", "#f7d4d2", "#f5f4fc"],
  tooltip: "#302d45", tooltipForeground: "#f0eefb", tooltipTag: "#403c5c", tooltipTagForeground: "#d4d0e8",
  syntax: {
    keyword: "#6fb4cc", string: "#f6c177", stringSpecial: "#ebbcba", value: "#f6c177", constant: "#f2859f",
    type: "#9ccfd8", function: "#ebbcba", property: "#9ccfd8", parameter: "#c4a7e7", tag: "#9ccfd8",
    comment: "#9c97b8", punctuation: "#b8b4cf", meta: "#c4a7e7",
  },
});
