import { z } from "zod";

export const OPEN_WEIGHT_FONTS = [
  { id: "jetbrains-mono", name: "JetBrains Mono", category: "Coding mono", bundled: true },
  { id: "ibm-plex-mono", name: "IBM Plex Mono", category: "Coding mono", bundled: true },
  { id: "space-mono", name: "Space Mono", category: "Space mono", bundled: true },
  { id: "geist-mono", name: "Geist Mono", category: "Coding mono", bundled: true },
  { id: "fira-code", name: "Fira Code", category: "Coding mono", bundled: true },
  { id: "space-grotesk", name: "Space Grotesk", category: "Interface sans", bundled: true },
  { id: "inter", name: "Inter", category: "Interface sans", bundled: true },
  { id: "commit-mono", name: "Commit Mono", category: "Coding mono", bundled: false },
  { id: "maple-mono", name: "Maple Mono", category: "Coding mono", bundled: false },
  { id: "intel-one-mono", name: "Intel One Mono", category: "Coding mono", bundled: false },
  { id: "victor-mono", name: "Victor Mono", category: "Coding mono", bundled: false },
  { id: "cascadia-code", name: "Cascadia Code", category: "Coding mono", bundled: false },
  { id: "source-code-pro", name: "Source Code Pro", category: "Coding mono", bundled: false },
  { id: "iosevka", name: "Iosevka", category: "Coding mono", bundled: false },
  { id: "ibm-plex-sans", name: "IBM Plex Sans", category: "Interface sans", bundled: false },
] as const;

type CatalogFont = (typeof OPEN_WEIGHT_FONTS)[number];
export type OpenWeightFontId = CatalogFont["id"];
export type ImportedFontId = `local-${string}`;

export const INTERFACE_OPEN_WEIGHT_FONTS = OPEN_WEIGHT_FONTS.filter(
  (font) => font.category === "Interface sans",
).map((font) => font.id);
export const CODE_OPEN_WEIGHT_FONTS = OPEN_WEIGHT_FONTS.filter(
  (font) => font.category !== "Interface sans",
).map((font) => font.id);

export const downloadableFontIdSchema = z.enum(
  OPEN_WEIGHT_FONTS.filter((font) => !font.bundled).map((font) => font.id),
);

const catalog = new Map(OPEN_WEIGHT_FONTS.map((font) => [font.id as string, font]));
export const openWeightFont = (id: string) => catalog.get(id);
export const fontFamily = (id: OpenWeightFontId | ImportedFontId): string => `Orvlet Font ${id}`;
export const fontSpecimenFamily = (id: OpenWeightFontId): string => `Orvlet Specimen ${id}`;

export const importedFontIdSchema = z.custom<ImportedFontId>(
  (value) => typeof value === "string" && /^local-[a-f0-9]{64}$/.test(value),
);
export const fontLibraryIdSchema = z.union([importedFontIdSchema, downloadableFontIdSchema]);
export type FontLibraryId = z.infer<typeof fontLibraryIdSchema>;
export type DownloadableFontId = z.infer<typeof downloadableFontIdSchema>;

export const FONT_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const FONT_LIBRARY_MAX_FACES = 24;
export const fontLibraryEntrySchema = z.object({
  id: fontLibraryIdSchema,
  name: z.string().min(1).max(80),
  weight: z.string().regex(/^\d{3}(?: \d{3})?$/),
});
export const fontLibraryListSchema = z.array(fontLibraryEntrySchema).max(FONT_LIBRARY_MAX_FACES);
export type FontLibraryEntry = z.infer<typeof fontLibraryEntrySchema>;
export const fontFileDataSchema = z
  .string()
  .min(1)
  .max(4 * Math.ceil(FONT_FILE_MAX_BYTES / 3));
export const fontImportTokenSchema = z.uuid();

export const fontImportCandidateSchema = z.object({
  token: fontImportTokenSchema,
  data: fontFileDataSchema,
});

export interface LocalFontLibrary {
  list(): Promise<FontLibraryEntry[]>;
  read(id: FontLibraryId): Promise<string | null>;
  install(id: DownloadableFontId): Promise<void>;
  pickImport(): Promise<z.infer<typeof fontImportCandidateSchema> | null>;
  finishImport(token: string, accept: boolean): Promise<void>;
  remove(id: FontLibraryId): Promise<void>;
  showFolder(): Promise<void>;
  reveal(id: FontLibraryId): Promise<void>;
  onChange(handler: () => void): () => void;
}

export const FontLibraryChannels = {
  List: "font-library:list",
  Read: "font-library:read",
  Install: "font-library:install",
  PickImport: "font-library:pick-import",
  FinishImport: "font-library:finish-import",
  Remove: "font-library:remove",
  Reveal: "font-library:reveal",
  ShowFolder: "font-library:show-folder",
  Changed: "font-library:changed",
} as const;
