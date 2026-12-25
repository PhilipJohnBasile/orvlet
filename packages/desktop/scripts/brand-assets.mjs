// Pure (no browser, no writes) half of the brand-asset pipeline: it reads the logo source SVGs and produces every
// text artifact derived from them. generate-brand-assets.mjs writes these and rasterizes the images;
// tests/orvlet-identity.test.mjs uses the same functions to prove the checked-in copies are current.
// Contract and regeneration command: specs/orvlet-identity.md ("Brand assets").
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const BRAND_SOURCE_PATH = "packages/desktop/build/icon-source.svg";
/** Optional pixel-grid rendition used for outputs of this size or smaller. */
export const BRAND_SMALL_SOURCE_PATH = "packages/desktop/build/icon-source-small.svg";
export const SMALL_SOURCE_MAX_PIXELS = 32;

export const GENERATED_REGION_BEGIN =
  "<!-- orvlet-app-icon:begin (generated: pnpm --filter @orvlet/desktop brand:generate) -->";
export const GENERATED_REGION_END = "<!-- orvlet-app-icon:end -->";

/**
 * Inline app-icon SVGs that are painted before any bundle loads, so they cannot import the React component.
 * The desktop renderer has no pre-bundle splash: it paints the app shell itself (specs/standalone-desktop.md).
 */
export const INLINE_APP_ICON_TARGETS = [
  { path: "packages/web/index.html", className: "orvlet-boot-loading__logo", size: 96 },
  { path: "packages/desktop/src/main/aboutWindow.ts", className: "app-logo", size: 52 },
];
export const MARK_GEOMETRY_MODULE_PATH =
  "packages/ui/src/components/ui/orvletMarkGeometry.generated.ts";
export const SIDEBAR_LOGO_PATH = "packages/ui/src/assets/brand/logo-orvlet.svg";
export const WEB_INDEX_PATH = "packages/web/index.html";

const SHAPE_TAGS = new Set(["path", "circle", "ellipse", "rect", "line", "polyline", "polygon"]);
const PAINT_ATTRIBUTES = ["fill", "stroke"];

function parseAttributes(source) {
  const attributes = {};
  for (const match of source.matchAll(/([A-Za-z_:][-A-Za-z0-9_:.]*)="([^"]*)"/g)) {
    attributes[match[1]] = match[2];
  }
  return attributes;
}

/**
 * Parses a logo source: one full-canvas `<rect id="orvlet-tile">` and one `<g id="orvlet-mark">` of self-closing
 * shapes painted in a single color. Anything else fails loudly instead of producing a partial logo.
 */
export function parseBrandSvg(text, label = "logo source") {
  const svg = text.replace(/<!--[\s\S]*?-->/g, "");
  const root = svg.match(/<svg\b([^>]*)>/);
  if (!root) throw new Error(`${label}: no <svg> root element`);
  const rootAttributes = parseAttributes(root[1]);
  const viewBox = rootAttributes.viewBox;
  const [minX, minY, width, height] = (viewBox ?? "").split(/[\s,]+/).map(Number);
  if (
    ![minX, minY, width, height].every(Number.isFinite) ||
    minX !== 0 ||
    minY !== 0 ||
    width !== height
  ) {
    throw new Error(`${label}: viewBox must be a square starting at 0 0, got "${viewBox}"`);
  }
  const tileMatch = svg.match(/<rect\b([^>]*\bid="orvlet-tile"[^>]*)\/>/);
  if (!tileMatch) throw new Error(`${label}: missing <rect id="orvlet-tile" .../>`);
  const tile = parseAttributes(tileMatch[1]);
  if (Number(tile.width) !== width || Number(tile.height) !== height || !tile.fill) {
    throw new Error(`${label}: orvlet-tile must fill the whole canvas and set fill`);
  }
  const markMatch = svg.match(/<g\b[^>]*\bid="orvlet-mark"[^>]*>([\s\S]*?)<\/g>/);
  if (!markMatch) throw new Error(`${label}: missing <g id="orvlet-mark">`);
  const shapes = [];
  const leftover = markMatch[1].replace(/<([a-z]+)\b([^>]*?)\/>/g, (_whole, tag, rawAttributes) => {
    if (!SHAPE_TAGS.has(tag)) throw new Error(`${label}: unsupported mark element <${tag}>`);
    shapes.push({ tag, attributes: parseAttributes(rawAttributes) });
    return "";
  });
  if (leftover.trim() !== "" || shapes.length === 0) {
    throw new Error(`${label}: orvlet-mark may only contain self-closing shape elements`);
  }
  const paints = new Set(
    shapes.flatMap((shape) =>
      PAINT_ATTRIBUTES.map((name) => shape.attributes[name]).filter(
        (value) => value && value !== "none",
      ),
    ),
  );
  if (paints.size !== 1) {
    throw new Error(
      `${label}: the mark must use exactly one color, found ${[...paints].join(", ") || "none"}`,
    );
  }
  const [markColor] = paints;
  return {
    size: width,
    tileColor: tile.fill,
    tileRadius: Number(tile.rx ?? 0),
    markColor,
    shapes,
    rootAttributes,
  };
}

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export async function readBrandSources(root = REPO_ROOT) {
  const read = (path) => readFile(join(root, path), "utf8");
  const mainText = await read(BRAND_SOURCE_PATH);
  const main = parseBrandSvg(mainText, BRAND_SOURCE_PATH);
  let small = null;
  let smallText = null;
  try {
    smallText = await read(BRAND_SMALL_SOURCE_PATH);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (smallText !== null) {
    small = parseBrandSvg(smallText, BRAND_SMALL_SOURCE_PATH);
    const drawnFor = small.rootAttributes["data-drawn-for-sha256"];
    if (drawnFor !== sha256(mainText)) {
      throw new Error(
        `${BRAND_SMALL_SOURCE_PATH} was drawn for a different ${BRAND_SOURCE_PATH} ` +
          `(data-drawn-for-sha256=${drawnFor ?? "missing"}, current ${sha256(mainText)}). ` +
          "Redraw it for the new logo and update the hash, or delete it to derive small sizes from the main source.",
      );
    }
  }
  return { main, small, mainText };
}

/** Rounds a percentage so generated markup stays stable and readable. */
export function tileCornerRadiusPercent(source) {
  return `${Number(((source.tileRadius / source.size) * 100).toFixed(4))}%`;
}

function shapeMarkup(shape, color) {
  const attributes = Object.entries(shape.attributes)
    .map(
      ([name, value]) =>
        `${name}="${PAINT_ATTRIBUTES.includes(name) && value !== "none" ? color : value}"`,
    )
    .join(" ");
  return `<${shape.tag} ${attributes} />`;
}

/**
 * Standalone SVG markup for the app icon (tile + mark) or the bare mark.
 * `markColor` overrides the mark paint (e.g. "currentColor" or "#000000" for a template image).
 */
export function renderBrandSvg(
  source,
  { tile = true, markColor = source.markColor, width, height, attributes = {} } = {},
) {
  const rootAttributes = {
    xmlns: "http://www.w3.org/2000/svg",
    ...(width === undefined ? {} : { width: String(width) }),
    ...(height === undefined ? {} : { height: String(height) }),
    viewBox: `0 0 ${source.size} ${source.size}`,
    fill: "none",
    ...attributes,
  };
  const lines = [
    `<svg ${Object.entries(rootAttributes)
      .map(([k, v]) => `${k}="${v}"`)
      .join(" ")}>`,
  ];
  if (tile) {
    lines.push(
      `  <rect width="${source.size}" height="${source.size}" rx="${source.tileRadius}" fill="${source.tileColor}" />`,
    );
  }
  for (const shape of source.shapes) lines.push(`  ${shapeMarkup(shape, markColor)}`);
  lines.push("</svg>");
  return lines.join("\n");
}

export function renderInlineAppIcon(source, { className, size }) {
  return renderBrandSvg(source, {
    width: size,
    height: size,
    attributes: {
      class: className,
      style: `border-radius: ${tileCornerRadiusPercent(source)}`,
      "aria-hidden": "true",
      focusable: "false",
    },
  });
}

/** Replaces the generated region in a file, keeping the begin marker's indentation for every line. */
export function replaceGeneratedRegion(text, markup, label = "file") {
  const begin = text.indexOf(GENERATED_REGION_BEGIN);
  const end = text.indexOf(GENERATED_REGION_END);
  if (begin < 0 || end < begin)
    throw new Error(`${label}: missing generated app-icon region markers`);
  const lineStart = text.lastIndexOf("\n", begin) + 1;
  const indent = text.slice(lineStart, begin);
  const body = markup
    .split("\n")
    .map((line) => `${indent}${line}`)
    .join("\n");
  return `${text.slice(0, begin)}${GENERATED_REGION_BEGIN}\n${body}\n${indent}${text.slice(end)}`;
}

export function extractGeneratedRegion(text) {
  const begin = text.indexOf(GENERATED_REGION_BEGIN);
  const end = text.indexOf(GENERATED_REGION_END);
  return begin < 0 || end < begin ? null : text.slice(begin, end + GENERATED_REGION_END.length);
}

const toReactAttributeName = (name) =>
  name.replace(/-([a-z])/g, (_whole, letter) => letter.toUpperCase());

export function renderMarkGeometryModule(source) {
  const shapeLines = source.shapes.map((shape) => {
    const entries = Object.entries(shape.attributes).map(([name, value]) => {
      const reactName = toReactAttributeName(name);
      const key = /^[A-Za-z_$][\w$]*$/.test(reactName) ? reactName : JSON.stringify(reactName);
      const rendered =
        PAINT_ATTRIBUTES.includes(name) && value !== "none" ? "MARK_PAINT" : JSON.stringify(value);
      return `${key}: ${rendered}`;
    });
    return [
      "  {",
      `    tag: "${shape.tag}",`,
      "    attributes: {",
      ...entries.map((entry) => `      ${entry},`),
      "    },",
      "  },",
    ].join("\n");
  });
  return `// Generated by packages/desktop/scripts/generate-brand-assets.mjs from ${BRAND_SOURCE_PATH}.
// Do not edit by hand: change the source SVG and run \`pnpm --filter @orvlet/desktop brand:generate\`.

export type OrvletMarkShapeTag =
${[...SHAPE_TAGS].map((tag) => `  | "${tag}"`).join("\n")};

export interface OrvletMarkShape {
  tag: OrvletMarkShapeTag;
  /** SVG attributes in React spelling; paint attributes hold MARK_PAINT, replaced with the requested color. */
  attributes: Readonly<Record<string, string>>;
}

/** Placeholder for the mark's single paint color in ORVLET_MARK_SHAPES. */
export const MARK_PAINT = "__orvlet_mark_paint__";
export const ORVLET_MARK_VIEW_BOX = "0 0 ${source.size} ${source.size}";
export const ORVLET_APP_ICON_TILE = {
  size: ${source.size},
  radius: ${source.tileRadius},
  color: "${source.tileColor}",
} as const;
export const ORVLET_APP_ICON_CORNER_RADIUS = "${tileCornerRadiusPercent(source)}";
export const ORVLET_APP_ICON_MARK_COLOR = "${source.markColor}";

export const ORVLET_MARK_SHAPES: readonly OrvletMarkShape[] = [
${shapeLines.join("\n")}
];
`;
}

/** Every text artifact derived from the sources, keyed by repository path. */
export async function renderBrandTextArtifacts(root = REPO_ROOT) {
  const { main } = await readBrandSources(root);
  const read = (path) => readFile(join(root, path), "utf8");
  const artifacts = new Map();
  artifacts.set(MARK_GEOMETRY_MODULE_PATH, renderMarkGeometryModule(main));
  artifacts.set(SIDEBAR_LOGO_PATH, `${renderBrandSvg(main, { width: 18, height: 18 })}\n`);
  for (const target of INLINE_APP_ICON_TARGETS) {
    const current = artifacts.get(target.path) ?? (await read(target.path));
    artifacts.set(
      target.path,
      replaceGeneratedRegion(current, renderInlineAppIcon(main, target), target.path),
    );
  }
  return artifacts;
}

export function replaceWebFaviconDataUri(text, pngBase64) {
  const pattern =
    /(<link\s+rel="icon"\s+type="image\/png"\s+href="data:image\/png;base64,)[^"]*(")/;
  if (!pattern.test(text)) throw new Error(`${WEB_INDEX_PATH}: inline PNG favicon link not found`);
  return text.replace(pattern, `$1${pngBase64}$2`);
}
