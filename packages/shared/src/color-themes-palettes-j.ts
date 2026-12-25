// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Built-in theme palettes, part 10 (specs/themes.md): Mint Obsidian, Charcoal Apricot, Inky Paper, Wave Indigo.
// Curated developer palettes inspired by standout VS Code showcase color moods, with calibrated syntax tokens.
import { fullTheme } from "./color-themes-builder.js";

// Mint Obsidian: Minimalist blue-black obsidian with luminous seafoam-mint and ice syntax.
export const mintObsidianLight = fullTheme({
  dark: false, ink: [28, 38, 44], brandRgb: [10, 108, 90],
  background: "#f1f6f5", backgroundAlt: "rgba(225, 236, 234, 0.74)", backgroundWinAlt: "#e8f0ee",
  header: "#f1f6f5", sidebar: "#dfebe9", card: "#fcfefe", popover: "#ffffff", menu: "#ffffff",
  foreground: "#1c262c", foregroundSubtle: "#445761", foregroundSubtlest: "#4e626c", foregroundInverse: "#fcfefe",
  brand: "#0a6c5a", iconBlue: "#265a96", accent: "#d4efe9", primary: "#0a6c5a", primaryForeground: "#ffffff",
  secondary: "#dfebe9", ring: "#085e4e",
  success: "#176e4b", successForeground: "#ffffff", warning: "#945000", warningForeground: "#ffffff",
  destructive: "#b82648", destructiveForeground: "#ffffff",
  idleTask: "#594db8", idleTaskSurface: "#eceaf9", confirmationSurface: "#dcf2e9", confirmationForeground: "#176e4b",
  findHighlight: "#fcedcc", findHighlightActive: "#ebb344",
  terminalBg: "#f6faf9", terminalFg: "#1c262c", terminalCursor: "#0a6c5a",
  ansi: ["#34454f", "#b82648", "#0a6c5a", "#945000", "#265a96", "#7846a8", "#0d6b7d", "#84969a", "#5a6e75", "#d43d60", "#138c76", "#b56f0a", "#3b75bd", "#9461c4", "#15899e", "#141c21"],
  tooltip: "#1c262c", tooltipForeground: "#f1f6f5", tooltipTag: "#2e3e47", tooltipTagForeground: "#cfe0e2",
  syntax: {
    keyword: "#485d78", string: "#0a6c5a", stringSpecial: "#0d6b7d", value: "#0a6c5a", constant: "#265a96",
    type: "#265a96", function: "#1b5f8f", property: "#0d6b7d", parameter: "#34454f", tag: "#0a6c5a",
    comment: "#526570", punctuation: "#445761", meta: "#7846a8",
  },
});

export const mintObsidianDark = fullTheme({
  dark: true, ink: [228, 240, 251], brandRgb: [93, 228, 199],
  background: "#131620", backgroundAlt: "rgba(13, 15, 22, 0.78)", backgroundWinAlt: "#0d0f16",
  header: "#131620", sidebar: "#0d0f16", card: "#1c202e", popover: "#24293b", menu: "#24293b",
  foreground: "#e4f0fb", foregroundSubtle: "#a6accd", foregroundSubtlest: "#9198ba", foregroundInverse: "#0d0f16",
  brand: "#5de4c7", iconBlue: "#89ddff", accent: "#173836", primary: "#5de4c7", primaryForeground: "#071f1a",
  secondary: "#232838", ring: "#5de4c7",
  success: "#68e0b2", successForeground: "#061f16", warning: "#fffac2", warningForeground: "#221e04",
  destructive: "#f07c9e", destructiveForeground: "#24060f",
  idleTask: "#b4b4f5", idleTaskSurface: "#242645", confirmationSurface: "#15332b", confirmationForeground: "#8cf0ca",
  findHighlight: "#473c18", findHighlightActive: "#e6c660",
  terminalBg: "#0d0f16", terminalFg: "#e4f0fb", terminalCursor: "#5de4c7",
  ansi: ["#282d3e", "#f07c9e", "#5de4c7", "#fffac2", "#89ddff", "#d0b2f7", "#add7ff", "#c5cfe0", "#656d8a", "#ffa0bc", "#8cf2dc", "#fffdd9", "#b3e9ff", "#e2cdfc", "#cfe8ff", "#f5faff"],
  tooltip: "#282e42", tooltipForeground: "#eef6ff", tooltipTag: "#373f59", tooltipTagForeground: "#cbd5eb",
  syntax: {
    keyword: "#add7ff", string: "#5de4c7", stringSpecial: "#89ddff", value: "#5de4c7", constant: "#add7ff",
    type: "#add7ff", function: "#89ddff", property: "#e4f0fb", parameter: "#c5cfe0", tag: "#5de4c7",
    comment: "#9198ba", punctuation: "#a6accd", meta: "#fffac2",
  },
});

// Charcoal Apricot: Matte carbon minimalism accented with restrained warm apricot and mint.
export const charcoalApricotLight = fullTheme({
  dark: false, ink: [28, 28, 28], brandRgb: [161, 73, 10],
  background: "#f6f4f1", backgroundAlt: "rgba(235, 232, 227, 0.74)", backgroundWinAlt: "#eeebe6",
  header: "#f6f4f1", sidebar: "#e8e4dd", card: "#fffefe", popover: "#ffffff", menu: "#ffffff",
  foreground: "#1c1c1c", foregroundSubtle: "#524f4b", foregroundSubtlest: "#5c5854", foregroundInverse: "#fffefe",
  brand: "#9c4709", iconBlue: "#1d6370", accent: "#f7e5d2", primary: "#1c1c1c", primaryForeground: "#fffefe",
  secondary: "#e8e4dd", ring: "#8a3e07",
  success: "#146e54", successForeground: "#ffffff", warning: "#945000", warningForeground: "#ffffff",
  destructive: "#b8282c", destructiveForeground: "#ffffff",
  idleTask: "#6a4db5", idleTaskSurface: "#f0ecfa", confirmationSurface: "#dff2eb", confirmationForeground: "#146e54",
  findHighlight: "#fcecd0", findHighlightActive: "#ebae44",
  terminalBg: "#faf8f5", terminalFg: "#1c1c1c", terminalCursor: "#9c4709",
  ansi: ["#3a3836", "#b8282c", "#146e54", "#9c4709", "#1d6370", "#764ca6", "#116e66", "#8c8882", "#635f5b", "#d44246", "#1d8f6e", "#bd6614", "#2c7f8f", "#9164c2", "#188f85", "#141414"],
  tooltip: "#1c1c1c", tooltipForeground: "#f6f4f1", tooltipTag: "#33312f", tooltipTagForeground: "#dedad4",
  syntax: {
    keyword: "#54524f", string: "#146e54", stringSpecial: "#116e66", value: "#9c4709", constant: "#9c4709",
    type: "#9c4709", function: "#9c4709", property: "#363432", parameter: "#4f4c49", tag: "#9c4709",
    comment: "#5e5a56", punctuation: "#4c4946", meta: "#146e54",
  },
});

export const charcoalApricotDark = fullTheme({
  dark: true, ink: [242, 240, 237], brandRgb: [255, 199, 153],
  background: "#101010", backgroundAlt: "rgba(11, 11, 11, 0.78)", backgroundWinAlt: "#090909",
  header: "#101010", sidebar: "#090909", card: "#1a1a1a", popover: "#232323", menu: "#232323",
  foreground: "#f0eee9", foregroundSubtle: "#b3afa9", foregroundSubtlest: "#9c9892", foregroundInverse: "#090909",
  brand: "#ffc799", iconBlue: "#99ffe4", accent: "#36281c", primary: "#ffc799", primaryForeground: "#1c1106",
  secondary: "#242424", ring: "#ffc799",
  success: "#80f5d4", successForeground: "#061f18", warning: "#ffd085", warningForeground: "#201402",
  destructive: "#ff8080", destructiveForeground: "#220606",
  idleTask: "#d4b5ff", idleTaskSurface: "#2a223b", confirmationSurface: "#163029", confirmationForeground: "#a3fae2",
  findHighlight: "#473414", findHighlightActive: "#e6a452",
  terminalBg: "#090909", terminalFg: "#f0eee9", terminalCursor: "#ffc799",
  ansi: ["#2e2e2e", "#ff8080", "#99ffe4", "#ffc799", "#8ecae6", "#d4b5ff", "#99ffe4", "#ccc9c4", "#706e6a", "#ffa3a3", "#bdffed", "#ffdcbf", "#b3def2", "#e4cfff", "#bdffed", "#ffffff"],
  tooltip: "#2b2b2b", tooltipForeground: "#f7f5f2", tooltipTag: "#3d3d3d", tooltipTagForeground: "#dbd8d2",
  syntax: {
    keyword: "#b3afa9", string: "#99ffe4", stringSpecial: "#99ffe4", value: "#ffc799", constant: "#ffc799",
    type: "#ffc799", function: "#ffc799", property: "#f0eee9", parameter: "#d6d3cd", tag: "#ffc799",
    comment: "#9c9892", punctuation: "#b3afa9", meta: "#99ffe4",
  },
});

// Inky Paper: Cream book paper, fountain-pen ink, and archival jewel-tone syntax.
export const inkyPaperLight = fullTheme({
  dark: false, ink: [16, 15, 15], brandRgb: [36, 131, 123],
  background: "#fdfaf0", backgroundAlt: "rgba(242, 240, 229, 0.74)", backgroundWinAlt: "#f6f3e6",
  header: "#fdfaf0", sidebar: "#f0ede0", card: "#fffffc", popover: "#ffffff", menu: "#ffffff",
  foreground: "#161515", foregroundSubtle: "#4f4d48", foregroundSubtlest: "#595751", foregroundInverse: "#fffffc",
  brand: "#1e6e68", iconBlue: "#1d589e", accent: "#dfefec", primary: "#1e6e68", primaryForeground: "#fffffc",
  secondary: "#f0ede0", ring: "#185e58",
  success: "#4e6b14", successForeground: "#ffffff", warning: "#965206", warningForeground: "#ffffff",
  destructive: "#af2a24", destructiveForeground: "#ffffff",
  idleTask: "#5e409d", idleTaskSurface: "#eeeaf8", confirmationSurface: "#e6efd8", confirmationForeground: "#4e6b14",
  findHighlight: "#faecc4", findHighlightActive: "#e3ab34",
  terminalBg: "#fffdf5", terminalFg: "#161515", terminalCursor: "#1e6e68",
  ansi: ["#383633", "#af2a24", "#4e6b14", "#965206", "#1d589e", "#942b62", "#1e6e68", "#8f8b82", "#66635c", "#c94038", "#648a1c", "#b86f12", "#3270bd", "#b0407a", "#288c84", "#100f0f"],
  tooltip: "#161515", tooltipForeground: "#fdfaf0", tooltipTag: "#2e2c2a", tooltipTagForeground: "#e3dfd2",
  syntax: {
    keyword: "#4e6b14", string: "#1e6e68", stringSpecial: "#942b62", value: "#5e409d", constant: "#5e409d",
    type: "#965206", function: "#965206", property: "#1d589e", parameter: "#383633", tag: "#1d589e",
    comment: "#5e5b54", punctuation: "#4a4843", meta: "#af2a24",
  },
});

export const inkyPaperDark = fullTheme({
  dark: true, ink: [222, 219, 209], brandRgb: [58, 169, 159],
  background: "#121110", backgroundAlt: "rgba(14, 13, 12, 0.78)", backgroundWinAlt: "#0c0b0a",
  header: "#121110", sidebar: "#0c0b0a", card: "#1e1d1b", popover: "#262522", menu: "#262522",
  foreground: "#e4e0d5", foregroundSubtle: "#b3afa4", foregroundSubtlest: "#9e9a8f", foregroundInverse: "#0c0b0a",
  brand: "#4cc2b7", iconBlue: "#6aa8eb", accent: "#193836", primary: "#4cc2b7", primaryForeground: "#051f1d",
  secondary: "#262421", ring: "#4cc2b7",
  success: "#9ec450", successForeground: "#121d04", warning: "#e3b242", warningForeground: "#201502",
  destructive: "#e8786d", destructiveForeground: "#220806",
  idleTask: "#b29be6", idleTaskSurface: "#28233d", confirmationSurface: "#223018", confirmationForeground: "#b8dc6c",
  findHighlight: "#47370e", findHighlightActive: "#d9a330",
  terminalBg: "#0c0b0a", terminalFg: "#e4e0d5", terminalCursor: "#4cc2b7",
  ansi: ["#302e2b", "#e8786d", "#9ec450", "#e3b242", "#6aa8eb", "#e382b2", "#4cc2b7", "#ccc8bc", "#737068", "#ff9b91", "#b8dc6c", "#f5cc6c", "#94c4f7", "#f2a6cc", "#7ae0d6", "#f7f4eb"],
  tooltip: "#2e2c29", tooltipForeground: "#f2efe6", tooltipTag: "#403d39", tooltipTagForeground: "#d4d0c5",
  syntax: {
    keyword: "#9ec450", string: "#4cc2b7", stringSpecial: "#e382b2", value: "#b29be6", constant: "#b29be6",
    type: "#e3b242", function: "#e89f54", property: "#6aa8eb", parameter: "#e4e0d5", tag: "#6aa8eb",
    comment: "#9e9a8f", punctuation: "#bdb9ae", meta: "#e8786d",
  },
});

// Wave Indigo: Lotus washi paper, sumi-ink indigo, and woodblock pigment syntax.
export const waveIndigoLight = fullTheme({
  dark: false, ink: [44, 42, 58], brandRgb: [44, 80, 150],
  background: "#f4efdc", backgroundAlt: "rgba(232, 226, 202, 0.74)", backgroundWinAlt: "#ece5ce",
  header: "#f4efdc", sidebar: "#e6dec3", card: "#fcf9ee", popover: "#fffdf7", menu: "#fffdf7",
  foreground: "#292738", foregroundSubtle: "#49465c", foregroundSubtlest: "#534f66", foregroundInverse: "#fcf9ee",
  brand: "#2c5096", iconBlue: "#265c85", accent: "#dfe6f5", primary: "#2c5096", primaryForeground: "#fffdf7",
  secondary: "#e6dec3", ring: "#244482",
  success: "#3f6928", successForeground: "#ffffff", warning: "#965206", warningForeground: "#ffffff",
  destructive: "#b32a36", destructiveForeground: "#ffffff",
  idleTask: "#6e4696", idleTaskSurface: "#eee8f7", confirmationSurface: "#e4eedd", confirmationForeground: "#3f6928",
  findHighlight: "#f7eac0", findHighlightActive: "#e3a634",
  terminalBg: "#f8f4e4", terminalFg: "#292738", terminalCursor: "#2c5096",
  ansi: ["#434057", "#b32a36", "#3f6928", "#965206", "#2c5096", "#82418a", "#266873", "#8e8a9c", "#66627a", "#cc404c", "#528736", "#b86f12", "#406ab5", "#9c58a6", "#338594", "#1d1b29"],
  tooltip: "#292738", tooltipForeground: "#f6f2e2", tooltipTag: "#3e3b54", tooltipTagForeground: "#dcd8e8",
  syntax: {
    keyword: "#6e4696", string: "#3f6928", stringSpecial: "#9c4a14", value: "#9c386e", constant: "#9c4a14",
    type: "#266873", function: "#2c5096", property: "#7a5318", parameter: "#4b4766", tag: "#b32a36",
    comment: "#5e5a73", punctuation: "#4a475e", meta: "#82418a",
  },
});

export const waveIndigoDark = fullTheme({
  dark: true, ink: [220, 215, 186], brandRgb: [126, 156, 216],
  background: "#16161d", backgroundAlt: "rgba(15, 15, 20, 0.78)", backgroundWinAlt: "#0f0f14",
  header: "#16161d", sidebar: "#0f0f14", card: "#21212c", popover: "#292938", menu: "#292938",
  foreground: "#e2ddc4", foregroundSubtle: "#b6b19c", foregroundSubtlest: "#a29d89", foregroundInverse: "#0f0f14",
  brand: "#7e9cd8", iconBlue: "#7fb4ca", accent: "#252c44", primary: "#7e9cd8", primaryForeground: "#0d1322",
  secondary: "#2a2a38", ring: "#7e9cd8",
  success: "#98bb6c", successForeground: "#121c08", warning: "#e6c384", warningForeground: "#201704",
  destructive: "#e87882", destructiveForeground: "#22060a",
  idleTask: "#b099d6", idleTaskSurface: "#2c2642", confirmationSurface: "#202e1c", confirmationForeground: "#b2d485",
  findHighlight: "#473b1a", findHighlightActive: "#dca561",
  terminalBg: "#0f0f14", terminalFg: "#e2ddc4", terminalCursor: "#7e9cd8",
  ansi: ["#313142", "#e87882", "#98bb6c", "#e6c384", "#7e9cd8", "#b099d6", "#7fb4ca", "#cfc9b2", "#6e6e85", "#ff99a2", "#b4d689", "#f5d9a4", "#a3bef0", "#cbb8ed", "#a3d1e3", "#f5f0da"],
  tooltip: "#303040", tooltipForeground: "#f0ebd3", tooltipTag: "#404054", tooltipTagForeground: "#d4cfb8",
  syntax: {
    keyword: "#b099d6", string: "#98bb6c", stringSpecial: "#e6c384", value: "#d694b8", constant: "#ffa066",
    type: "#7aa89f", function: "#7e9cd8", property: "#e6c384", parameter: "#c4b6d9", tag: "#e87882",
    comment: "#9c9a8e", punctuation: "#b8b4a4", meta: "#ffa066",
  },
});
