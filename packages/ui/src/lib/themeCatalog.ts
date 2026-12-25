import { BUILT_IN_COLOR_THEMES, colorThemeName, type ColorThemeId } from "@orvlet/shared/color-themes";
import { SEASONAL_THEME_IDS } from "@orvlet/shared/seasonal-themes";
import { themeSlotKey, type AppearancePreferences, type ThemeSlot } from "@orvlet/shared/appearance-preferences";

type CatalogId = Exclude<ColorThemeId, "custom">;
const MOODS: Record<CatalogId, string> = {
  clean: "Quiet neutrals and a clear blue accent",
  odyssey: "Deep space with red signals",
  default: "Classic Orvlet neutrals",
  slate: "Cool stone and soft blue",
  paper: "Warm desk paper and ink",
  forest: "Evergreen and moss",
  midnight: "Ink blue and starlight",
  dusk: "Soft violet at twilight",
  ocean: "Calm blue with aqua accents",
  "high-contrast": "Crisp surfaces and bold separation",
  blueberry: "Berry tones and cool lavender",
  cappuccino: "Warm coffee and cream",
  moonlight: "Night blue and violet light",
  skyline: "City blue and cool air",
  catalog: "Print ink and soft paper",
  "water-bearer": "Mineral blue and turquoise",
  graphite: "Monochrome paper and carbon graphite",
  sage: "Botanical celadon and basalt moss",
  amber: "Warm stone and burnished bronze",
  terracotta: "Limestone travertine and sienna clay",
  "tokyo-ink": "Stormy indigo night and lantern highlights",
  "nordic-frost": "Polar slate, snow paper, and frost cyan",
  "retro-groove": "Warm parchment and burnished ochre",
  "velvet-rose": "Soho dusk iris and muted rosewood",
  "pastel-mocha": "Creamy latte and cozy pastel mocha",
  "moss-paper": "Botanical parchment and leafy olive slate",
  "mirage-gold": "Maritime twilight and luminous marigold",
  "vampire-plum": "Nocturnal plum with electric orchid",
  "solstice-teal": "Precision cream and deep petrol teal",
  "obsidian-citrus": "Smoky charcoal with vivid citrus lime",
  "neon-twilight": "Retro twilight violet and laser cyan",
  "studio-graphite": "Balanced studio charcoal and sky blue",
  "mint-obsidian": "Minimalist obsidian with seafoam mint",
  "charcoal-apricot": "Matte carbon with warm apricot ink",
  "inky-paper": "Cream book paper and fountain-pen ink",
  "wave-indigo": "Lotus washi paper and sumi-ink indigo",
  spring: "Fresh green and blossom",
  summer: "Sunlight and clear water",
  autumn: "Copper leaves and earth tones",
  winter: "Frost and evergreen",
  halloween: "Pumpkin and late-night violet",
  "winter-holidays": "Festive evergreen and red",
  "new-year": "Midnight and a glint of gold",
  valentines: "Rose and soft plum",
  "lunar-new-year": "Vermilion and warm gold",
};

const ADAPTED = new Set<CatalogId>([
  "blueberry",
  "cappuccino",
  "moonlight",
  "skyline",
  "catalog",
  "water-bearer",
  "tokyo-ink",
  "nordic-frost",
  "retro-groove",
  "velvet-rose",
  "pastel-mocha",
  "mirage-gold",
  "vampire-plum",
  "solstice-teal",
  "obsidian-citrus",
  "neon-twilight",
]);
const SEASONAL = new Set<CatalogId>(SEASONAL_THEME_IDS);

export const THEME_CATALOG = [...BUILT_IN_COLOR_THEMES, ...SEASONAL_THEME_IDS].map((id) => ({
  id,
  name: colorThemeName(id),
  mood: MOODS[id],
  category: SEASONAL.has(id) ? "Seasonal" : ADAPTED.has(id) ? "Adapted" : "Core",
}));

export function themeOverrideSource(preferences: AppearancePreferences, slot: ThemeSlot): string | undefined {
  if (preferences.autoSeasonalThemes) return "Automatic seasonal switching";
  if (preferences.slotThemes?.[themeSlotKey(slot)]) return "The current appearance slot";
  return undefined;
}
