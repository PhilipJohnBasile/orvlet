// Original glyphs for the bundled official plugins and the plugin store's example-prompt document
// icons (specs/provider-neutral-models.md, "Bundled plugin and document glyphs"). Drawn here from
// plain geometric shapes and served as `data:image/svg+xml` URLs, so every consumer keeps the same
// image-URL interface. They replace PNG files whose origin was never recorded.

export type BundledPluginGlyph =
  | "documents"
  | "imageSearch"
  | "pdf"
  | "pluginCreator"
  | "presentations"
  | "spreadsheets";

/** Tile colour per glyph: a calm hue so the kinds stay apart at a glance. */
const TILE_FILL: Record<BundledPluginGlyph, string> = {
  documents: "#3f6fb5",
  imageSearch: "#7a5bb0",
  pdf: "#b5503f",
  pluginCreator: "#5c6470",
  presentations: "#c07a2c",
  spreadsheets: "#3d8a5a",
};

const STROKE = `fill="none" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"`;

/** A page outline with a cut top-right corner, shared by the document kinds. */
const PAGE = `<path ${STROKE} d="M8 5.5h5.5l3 3v10h-8.5z"/><path ${STROKE} d="M13.5 5.5v3h3"/>`;

const GLYPH_BODY: Record<BundledPluginGlyph, string> = {
  documents: `${PAGE}<path ${STROKE} d="M10 12h4.5M10 14.5h4.5M10 17h3"/>`,
  pdf: `${PAGE}<rect x="9.6" y="12" width="5.3" height="4.6" rx="0.8" fill="#ffffff"/>`,
  spreadsheets: `<rect ${STROKE} x="6" y="6.5" width="12" height="11" rx="1.2"/><path ${STROKE} d="M6 10.2h12M6 13.9h12M10 6.5v11M14 6.5v11"/>`,
  presentations: `<path ${STROKE} d="M5.5 6.5h13M6.5 6.5v8h11v-8M12 14.5v3M9.5 18.5l2.5-1 2.5 1"/><path ${STROKE} d="M9 12l2-2 1.6 1.4 2.4-2.4"/>`,
  imageSearch: `<rect ${STROKE} x="5.5" y="6" width="10" height="8.5" rx="1.2"/><path ${STROKE} d="M6.5 13l2.6-2.6 2.2 2.1"/><circle ${STROKE} cx="15.5" cy="15" r="2.6"/><path ${STROKE} d="M17.4 16.9l1.6 1.6"/>`,
  pluginCreator: `<rect ${STROKE} x="6" y="6" width="5" height="5" rx="1"/><rect ${STROKE} x="13" y="6" width="5" height="5" rx="1"/><rect ${STROKE} x="6" y="13" width="5" height="5" rx="1"/><path ${STROKE} d="M15.5 13v5M13 15.5h5"/>`,
};

/** The SVG markup of one glyph on its rounded tile. */
export function bundledPluginGlyphSvg(glyph: BundledPluginGlyph): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="128" height="128">` +
    `<rect width="24" height="24" rx="5.5" fill="${TILE_FILL[glyph]}"/>` +
    GLYPH_BODY[glyph] +
    `</svg>`
  );
}

/** The glyph as an image URL, usable anywhere a bundled icon URL was used before. */
export function bundledPluginGlyphUrl(glyph: BundledPluginGlyph): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(bundledPluginGlyphSvg(glyph))}`;
}
