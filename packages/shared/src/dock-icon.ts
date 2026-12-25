/**
 * Dock icon choice (specs/dock-icon-customization.md): the styles a user can pick and the pure
 * recoloring of the Orvlet mark. The mark is two colors (dark tile, light mark) with anti-aliased
 * edges, so every pixel is re-painted by where its brightness falls between the two source colors.
 */

export const DOCK_ICON_STYLES = ["default", "light", "blue", "green", "purple", "orange", "custom"] as const;
export type DockIconStyle = (typeof DOCK_ICON_STYLES)[number];

export const DOCK_ICON_LABELS: Record<DockIconStyle, string> = {
  default: "Default (dark)",
  light: "Light",
  blue: "Blue",
  green: "Green",
  purple: "Purple",
  orange: "Orange",
  custom: "Custom image",
};

type Rgb = readonly [number, number, number];

/** Source colors of `packages/desktop/build/icon-source.svg`. */
export const DOCK_ICON_SOURCE_TILE: Rgb = [0x0c, 0x0d, 0x10];
export const DOCK_ICON_SOURCE_MARK: Rgb = [0xf5, 0xf6, 0xf8];

/** Tile and mark colors of each recolored style. */
export const DOCK_ICON_PALETTES: Record<Exclude<DockIconStyle, "default" | "custom">, { tile: Rgb; mark: Rgb }> = {
  light: { tile: [0xf5, 0xf6, 0xf8], mark: [0x0c, 0x0d, 0x10] },
  blue: { tile: [0x0a, 0x63, 0xd6], mark: [0xff, 0xff, 0xff] },
  green: { tile: [0x16, 0x75, 0x3a], mark: [0xff, 0xff, 0xff] },
  purple: { tile: [0x7a, 0x3f, 0xd1], mark: [0xff, 0xff, 0xff] },
  orange: { tile: [0xb5, 0x4a, 0x00], mark: [0xff, 0xff, 0xff] },
};

export function isDockIconStyle(value: unknown): value is DockIconStyle {
  return typeof value === "string" && (DOCK_ICON_STYLES as readonly string[]).includes(value);
}

/** Largest custom image file accepted. */
export const DOCK_ICON_CUSTOM_MAX_BYTES = 10 * 1024 * 1024;

function luminance(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Recolors a premultiplied BGRA bitmap of the Orvlet mark (Electron `nativeImage.toBitmap()`) into
 * a new buffer of the same size. Fully transparent pixels stay transparent; alpha is kept. Pure.
 */
export function recolorDockIconBitmap(
  bgra: Uint8Array,
  palette: { tile: Rgb; mark: Rgb },
): Uint8Array {
  const out = new Uint8Array(bgra.length);
  const sourceTile = luminance(...DOCK_ICON_SOURCE_TILE);
  const sourceMark = luminance(...DOCK_ICON_SOURCE_MARK);
  for (let index = 0; index + 3 < bgra.length; index += 4) {
    const alpha = bgra[index + 3]!;
    if (alpha === 0) continue;
    const unpremultiply = 255 / alpha;
    const b = Math.min(255, bgra[index]! * unpremultiply);
    const g = Math.min(255, bgra[index + 1]! * unpremultiply);
    const r = Math.min(255, bgra[index + 2]! * unpremultiply);
    const t = Math.min(1, Math.max(0, (luminance(r, g, b) - sourceTile) / (sourceMark - sourceTile)));
    const scale = alpha / 255;
    out[index] = Math.round((palette.tile[2] * (1 - t) + palette.mark[2] * t) * scale);
    out[index + 1] = Math.round((palette.tile[1] * (1 - t) + palette.mark[1] * t) * scale);
    out[index + 2] = Math.round((palette.tile[0] * (1 - t) + palette.mark[0] * t) * scale);
    out[index + 3] = alpha;
  }
  return out;
}
