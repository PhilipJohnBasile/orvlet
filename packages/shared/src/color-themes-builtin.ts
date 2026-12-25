// Built-in color themes (specs/themes.md). Except `default` (the DESIGN.md palette in styles.css,
// sets nothing), every built-in sets the full token map in all three appearances and passes the
// contrast check (packages/shared/test/colorThemesContrast.test.ts, packages/ui/test/colorThemes.test.ts).
// Palettes live in color-themes-palettes-{a..j,dim-a..dim-f}.ts.
import type { BuiltInColorTheme, ColorThemeDefinition } from "./color-themes.js";
import { forestDark, forestLight, paperDark, paperLight, slateDark, slateLight } from "./color-themes-palettes-a.js";
import { duskDark, duskLight, highContrastDark, highContrastLight, midnightDark, midnightLight, oceanDark, oceanLight } from "./color-themes-palettes-b.js";
import { odysseyDark, odysseyLight } from "./color-themes-palettes-c.js";
import { cleanDark, cleanLight } from "./color-themes-palettes-e.js";
import {
  blueberryDark,
  blueberryLight,
  cappuccinoDark,
  cappuccinoLight,
  catalogDark,
  catalogLight,
  moonlightDark,
  moonlightLight,
  skylineDark,
  skylineLight,
  waterBearerDark,
  waterBearerLight,
} from "./color-themes-palettes-d.js";
import {
  amberDark,
  amberLight,
  graphiteDark,
  graphiteLight,
  sageDark,
  sageLight,
  terracottaDark,
  terracottaLight,
} from "./color-themes-palettes-f.js";
import {
  nordicFrostDark,
  nordicFrostLight,
  retroGrooveDark,
  retroGrooveLight,
  tokyoInkDark,
  tokyoInkLight,
  velvetRoseDark,
  velvetRoseLight,
} from "./color-themes-palettes-g.js";
import {
  mirageGoldDark,
  mirageGoldLight,
  mossPaperDark,
  mossPaperLight,
  pastelMochaDark,
  pastelMochaLight,
  vampirePlumDark,
  vampirePlumLight,
} from "./color-themes-palettes-h.js";
import {
  neonTwilightDark,
  neonTwilightLight,
  obsidianCitrusDark,
  obsidianCitrusLight,
  solsticeTealDark,
  solsticeTealLight,
  studioGraphiteDark,
  studioGraphiteLight,
} from "./color-themes-palettes-i.js";
import {
  charcoalApricotDark,
  charcoalApricotLight,
  inkyPaperDark,
  inkyPaperLight,
  mintObsidianDark,
  mintObsidianLight,
  waveIndigoDark,
  waveIndigoLight,
} from "./color-themes-palettes-j.js";
import { cleanDim, forestDim, odysseyDim, paperDim, slateDim } from "./color-themes-palettes-dim-a.js";
import { duskDim, highContrastDim, midnightDim, oceanDim } from "./color-themes-palettes-dim-c.js";
import {
  blueberryDim,
  cappuccinoDim,
  catalogDim,
  moonlightDim,
  skylineDim,
  waterBearerDim,
} from "./color-themes-palettes-dim-b.js";
import { amberDim, graphiteDim, sageDim, terracottaDim } from "./color-themes-palettes-dim-d.js";
import {
  mirageGoldDim,
  mossPaperDim,
  nordicFrostDim,
  pastelMochaDim,
  retroGrooveDim,
  tokyoInkDim,
  vampirePlumDim,
  velvetRoseDim,
} from "./color-themes-palettes-dim-e.js";
import {
  charcoalApricotDim,
  inkyPaperDim,
  mintObsidianDim,
  neonTwilightDim,
  obsidianCitrusDim,
  solsticeTealDim,
  studioGraphiteDim,
  waveIndigoDim,
} from "./color-themes-palettes-dim-f.js";

export const BUILT_IN_THEME_DEFINITIONS: Record<BuiltInColorTheme, ColorThemeDefinition> = {
  clean: { id: "clean", name: "Clean", light: cleanLight, dim: cleanDim, dark: cleanDark },
  odyssey: { id: "odyssey", name: "Odyssey", light: odysseyLight, dim: odysseyDim, dark: odysseyDark },
  default: { id: "default", name: "Default", light: {}, dim: {}, dark: {} },
  slate: { id: "slate", name: "Slate", light: slateLight, dim: slateDim, dark: slateDark },
  paper: { id: "paper", name: "Paper", light: paperLight, dim: paperDim, dark: paperDark },
  forest: { id: "forest", name: "Forest", light: forestLight, dim: forestDim, dark: forestDark },
  midnight: { id: "midnight", name: "Midnight", light: midnightLight, dim: midnightDim, dark: midnightDark },
  dusk: { id: "dusk", name: "Dusk", light: duskLight, dim: duskDim, dark: duskDark },
  ocean: { id: "ocean", name: "Ocean", light: oceanLight, dim: oceanDim, dark: oceanDark },
  "high-contrast": { id: "high-contrast", name: "High contrast", light: highContrastLight, dim: highContrastDim, dark: highContrastDark },
  blueberry: { id: "blueberry", name: "Blueberry", light: blueberryLight, dim: blueberryDim, dark: blueberryDark },
  cappuccino: { id: "cappuccino", name: "Cappuccino", light: cappuccinoLight, dim: cappuccinoDim, dark: cappuccinoDark },
  moonlight: { id: "moonlight", name: "Moonlight", light: moonlightLight, dim: moonlightDim, dark: moonlightDark },
  skyline: { id: "skyline", name: "Skyline", light: skylineLight, dim: skylineDim, dark: skylineDark },
  catalog: { id: "catalog", name: "Catalog", light: catalogLight, dim: catalogDim, dark: catalogDark },
  "water-bearer": { id: "water-bearer", name: "Water Bearer", light: waterBearerLight, dim: waterBearerDim, dark: waterBearerDark },
  graphite: { id: "graphite", name: "Graphite", light: graphiteLight, dim: graphiteDim, dark: graphiteDark },
  sage: { id: "sage", name: "Sage", light: sageLight, dim: sageDim, dark: sageDark },
  amber: { id: "amber", name: "Amber", light: amberLight, dim: amberDim, dark: amberDark },
  terracotta: { id: "terracotta", name: "Terracotta", light: terracottaLight, dim: terracottaDim, dark: terracottaDark },
  "tokyo-ink": { id: "tokyo-ink", name: "Tokyo Ink", light: tokyoInkLight, dim: tokyoInkDim, dark: tokyoInkDark },
  "nordic-frost": { id: "nordic-frost", name: "Nordic Frost", light: nordicFrostLight, dim: nordicFrostDim, dark: nordicFrostDark },
  "retro-groove": { id: "retro-groove", name: "Retro Groove", light: retroGrooveLight, dim: retroGrooveDim, dark: retroGrooveDark },
  "velvet-rose": { id: "velvet-rose", name: "Velvet Rose", light: velvetRoseLight, dim: velvetRoseDim, dark: velvetRoseDark },
  "pastel-mocha": { id: "pastel-mocha", name: "Pastel Mocha", light: pastelMochaLight, dim: pastelMochaDim, dark: pastelMochaDark },
  "moss-paper": { id: "moss-paper", name: "Moss Paper", light: mossPaperLight, dim: mossPaperDim, dark: mossPaperDark },
  "mirage-gold": { id: "mirage-gold", name: "Mirage Gold", light: mirageGoldLight, dim: mirageGoldDim, dark: mirageGoldDark },
  "vampire-plum": { id: "vampire-plum", name: "Vampire Plum", light: vampirePlumLight, dim: vampirePlumDim, dark: vampirePlumDark },
  "solstice-teal": { id: "solstice-teal", name: "Solstice Teal", light: solsticeTealLight, dim: solsticeTealDim, dark: solsticeTealDark },
  "obsidian-citrus": { id: "obsidian-citrus", name: "Obsidian Citrus", light: obsidianCitrusLight, dim: obsidianCitrusDim, dark: obsidianCitrusDark },
  "neon-twilight": { id: "neon-twilight", name: "Neon Twilight", light: neonTwilightLight, dim: neonTwilightDim, dark: neonTwilightDark },
  "studio-graphite": { id: "studio-graphite", name: "Studio Graphite", light: studioGraphiteLight, dim: studioGraphiteDim, dark: studioGraphiteDark },
  "mint-obsidian": { id: "mint-obsidian", name: "Mint Obsidian", light: mintObsidianLight, dim: mintObsidianDim, dark: mintObsidianDark },
  "charcoal-apricot": { id: "charcoal-apricot", name: "Charcoal Apricot", light: charcoalApricotLight, dim: charcoalApricotDim, dark: charcoalApricotDark },
  "inky-paper": { id: "inky-paper", name: "Inky Paper", light: inkyPaperLight, dim: inkyPaperDim, dark: inkyPaperDark },
  "wave-indigo": { id: "wave-indigo", name: "Wave Indigo", light: waveIndigoLight, dim: waveIndigoDim, dark: waveIndigoDark },
};
