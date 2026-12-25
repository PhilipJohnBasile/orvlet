// Orvlet's own `retro90` Shiki theme (specs/tui.md): neon magenta/cyan/yellow token colors on
// near-black indigo, matching the retro90 chrome palette. Registered with the shared highlighter
// on first use; nothing is downloaded.
import type { ThemeRegistration } from "@orvlet/shared/native-syntax";

export const RETRO90_SHIKI_THEME_NAME = "retro90";

export const RETRO90_SHIKI_THEME: ThemeRegistration = {
  name: RETRO90_SHIKI_THEME_NAME,
  displayName: "Retro 90",
  type: "dark",
  fg: "#f2f2ff",
  bg: "#0d0221",
  colors: {
    "editor.foreground": "#f2f2ff",
    "editor.background": "#0d0221",
  },
  tokenColors: [
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: "#8b8bd8", fontStyle: "italic" } },
    { scope: ["keyword", "storage", "storage.type", "keyword.control"], settings: { foreground: "#ff2fb3" } },
    { scope: ["string", "string.quoted", "string.template"], settings: { foreground: "#ffe600" } },
    { scope: ["constant.numeric", "constant.language", "constant.character"], settings: { foreground: "#ff9f1c" } },
    { scope: ["entity.name.function", "support.function", "meta.function-call"], settings: { foreground: "#00e5ff" } },
    { scope: ["entity.name.type", "entity.name.class", "support.type", "support.class"], settings: { foreground: "#3dff6e" } },
    { scope: ["variable", "variable.parameter", "meta.definition.variable"], settings: { foreground: "#f2f2ff" } },
    { scope: ["variable.other.property", "entity.name.tag"], settings: { foreground: "#00e5ff" } },
    { scope: ["entity.other.attribute-name"], settings: { foreground: "#ffe600" } },
    { scope: ["keyword.operator"], settings: { foreground: "#ff9de2" } },
    { scope: ["punctuation", "meta.brace"], settings: { foreground: "#c9c9ff" } },
    { scope: ["string.regexp"], settings: { foreground: "#3dff6e" } },
    { scope: ["invalid", "invalid.illegal"], settings: { foreground: "#ff3860" } },
  ],
};
