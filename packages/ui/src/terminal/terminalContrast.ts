// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Terminal minimum contrast floor and dim stripping (specs/terminal-contrast.md). xterm lifts text
// that falls under `minimumContrastRatio` against its live background without editing the palette;
// this module chooses the ratio (4.5 normally, 7 in increased-contrast mode), strips the SGR "dim"
// attribute in that mode so dim text stays readable, and offers the contrast math for checks.

export const TERMINAL_MIN_CONTRAST_RATIO = 4.5;
export const TERMINAL_HIGH_CONTRAST_RATIO = 7;

/** The `minimumContrastRatio` for the current appearance (`data-contrast="more"` on the root element). */
export function terminalContrastFloor(highContrast: boolean): number {
  return highContrast ? TERMINAL_HIGH_CONTRAST_RATIO : TERMINAL_MIN_CONTRAST_RATIO;
}

export function isHighContrastRoot(root: Pick<Element, "getAttribute"> | null | undefined): boolean {
  return root?.getAttribute("data-contrast") === "more";
}

const ESC = String.fromCharCode(0x1b);
const SGR = new RegExp(`${ESC}\\[([0-9;:]*)m`, "g");

/** Removes SGR 2 (dim/faint) from the text. Other attributes, 256-colour and truecolour parameters are untouched. */
export function stripDimAttribute(data: string): string {
  if (!data.includes(ESC)) return data;
  return data.replace(SGR, (sequence, raw: string) => {
    const params = raw === "" ? ["0"] : raw.split(";");
    const kept: string[] = [];
    for (let index = 0; index < params.length; index += 1) {
      const param = params[index]!;
      if ((param === "38" || param === "48" || param === "58") && params[index + 1] === "5") {
        kept.push(param, params[index + 1]!, params[index + 2] ?? "");
        index += 2;
      } else if ((param === "38" || param === "48" || param === "58") && params[index + 1] === "2") {
        kept.push(param, ...params.slice(index + 1, index + 5));
        index += 4;
      } else if (param !== "2") kept.push(param);
    }
    if (kept.length === params.length) return sequence;
    return kept.length === 0 ? "" : `${ESC}[${kept.join(";")}m`;
  });
}

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(rgb: readonly [number, number, number]): number {
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

export function contrastRatio(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const [light, dark] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** `foreground` moved toward white or black (whichever reaches it) until it meets `minimum` against `background`. */
export function liftToContrast(
  foreground: readonly [number, number, number],
  background: readonly [number, number, number],
  minimum: number,
): [number, number, number] {
  if (contrastRatio(foreground, background) >= minimum) return [...foreground];
  const target = relativeLuminance(background) > 0.18 ? 0 : 255;
  for (let step = 1; step <= 100; step += 1) {
    const mixed = foreground.map((value) => Math.round(value + ((target - value) * step) / 100)) as [number, number, number];
    if (contrastRatio(mixed, background) >= minimum) return mixed;
  }
  return [target, target, target];
}
