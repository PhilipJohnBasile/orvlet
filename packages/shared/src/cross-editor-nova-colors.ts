import { isThemeColorValue, parseThemeColor, type Rgba } from "./color-themes.js";
import type { NormalizedThemeColor } from "./cross-editor-translation-core.js";

// CSS named colors (including the alternate gray/grey spellings).
const NAMED_COLORS = new Map(
  `aliceblue:f0f8ff antiquewhite:faebd7 aqua:00ffff aquamarine:7fffd4 azure:f0ffff beige:f5f5dc
  bisque:ffe4c4 black:000000 blanchedalmond:ffebcd blue:0000ff blueviolet:8a2be2 brown:a52a2a burlywood:deb887
  cadetblue:5f9ea0 chartreuse:7fff00 chocolate:d2691e coral:ff7f50 cornflowerblue:6495ed cornsilk:fff8dc crimson:dc143c cyan:00ffff
  darkblue:00008b darkcyan:008b8b darkgoldenrod:b8860b darkgray:a9a9a9 darkgreen:006400 darkgrey:a9a9a9 darkkhaki:bdb76b
  darkmagenta:8b008b darkolivegreen:556b2f darkorange:ff8c00 darkorchid:9932cc darkred:8b0000 darksalmon:e9967a
  darkseagreen:8fbc8f darkslateblue:483d8b darkslategray:2f4f4f darkslategrey:2f4f4f darkturquoise:00ced1 darkviolet:9400d3
  deeppink:ff1493 deepskyblue:00bfff dimgray:696969 dimgrey:696969 dodgerblue:1e90ff firebrick:b22222 floralwhite:fffaf0 forestgreen:228b22
  fuchsia:ff00ff gainsboro:dcdcdc ghostwhite:f8f8ff gold:ffd700 goldenrod:daa520 gray:808080 green:008000 greenyellow:adff2f grey:808080
  honeydew:f0fff0 hotpink:ff69b4 indianred:cd5c5c indigo:4b0082 ivory:fffff0 khaki:f0e68c lavender:e6e6fa lavenderblush:fff0f5
  lawngreen:7cfc00 lemonchiffon:fffacd lightblue:add8e6 lightcoral:f08080 lightcyan:e0ffff lightgoldenrodyellow:fafad2
  lightgray:d3d3d3 lightgreen:90ee90 lightgrey:d3d3d3 lightpink:ffb6c1 lightsalmon:ffa07a lightseagreen:20b2aa
  lightskyblue:87cefa lightslategray:778899 lightslategrey:778899 lightsteelblue:b0c4de lightyellow:ffffe0 lime:00ff00 limegreen:32cd32
  linen:faf0e6 magenta:ff00ff maroon:800000 mediumaquamarine:66cdaa mediumblue:0000cd mediumorchid:ba55d3 mediumpurple:9370db
  mediumseagreen:3cb371 mediumslateblue:7b68ee mediumspringgreen:00fa9a mediumturquoise:48d1cc mediumvioletred:c71585
  midnightblue:191970 mintcream:f5fffa mistyrose:ffe4e1 moccasin:ffe4b5 navajowhite:ffdead navy:000080 oldlace:fdf5e6
  olive:808000 olivedrab:6b8e23 orange:ffa500 orangered:ff4500 orchid:da70d6 palegoldenrod:eee8aa palegreen:98fb98
  paleturquoise:afeeee palevioletred:db7093 papayawhip:ffefd5 peachpuff:ffdab9 peru:cd853f pink:ffc0cb plum:dda0dd
  powderblue:b0e0e6 purple:800080 rebeccapurple:663399 red:ff0000 rosybrown:bc8f8f royalblue:4169e1 saddlebrown:8b4513
  salmon:fa8072 sandybrown:f4a460 seagreen:2e8b57 seashell:fff5ee sienna:a0522d silver:c0c0c0 skyblue:87ceeb slateblue:6a5acd
  slategray:708090 slategrey:708090 snow:fffafa springgreen:00ff7f steelblue:4682b4 tan:d2b48c teal:008080 thistle:d8bfd8
  tomato:ff6347 turquoise:40e0d0 violet:ee82ee wheat:f5deb3 white:ffffff whitesmoke:f5f5f5 yellow:ffff00 yellowgreen:9acd32
  transparent:00000000`.split(/\s+/u).map((entry) => [entry.split(":")[0]!, `#${entry.split(":")[1]}`]),
);

const NUMBER = "[+-]?(?:[0-9]*\\.[0-9]+|[0-9]+)(?:e[+-]?[0-9]+)?";
const COMPONENT = `(${NUMBER}%?)`;
const HUE = `(${NUMBER}(?:deg|grad|rad|turn)?)`;
const P3 = new RegExp(`^color\\(\\s*display-p3\\s+${COMPONENT}\\s+${COMPONENT}\\s+${COMPONENT}(?:\\s*/\\s*${COMPONENT})?\\s*\\)$`, "iu");
const CYLINDRICAL = [
  new RegExp(`^(hs[bl]a?)\\(\\s*${HUE}\\s*,\\s*${COMPONENT}\\s*,\\s*${COMPONENT}(?:\\s*,\\s*${COMPONENT})?\\s*\\)$`, "iu"),
  new RegExp(`^(hs[bl]a?)\\(\\s*${HUE}\\s+${COMPONENT}\\s+${COMPONENT}(?:\\s*/\\s*${COMPONENT})?\\s*\\)$`, "iu"),
];

const clampUnit = (n: number) => Math.min(1, Math.max(0, n));
function unit(raw: string): number {
  return Number.parseFloat(raw) / (raw.endsWith("%") ? 100 : 1);
}

function hex({ r, g, b, a }: Rgba): string {
  const byte = (n: number) => Math.round(n).toString(16).padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}${a === 1 ? "" : byte(a * 255)}`;
}

function displayP3(match: RegExpExecArray): NormalizedThemeColor | undefined {
  const components = match.slice(1, 5).map((raw) => unit(raw ?? "1"));
  if (!components.every(Number.isFinite)) return undefined;
  const [r, g, b, a] = components as [number, number, number, number];
  const linearize = (n: number) => Math.sign(n) * (Math.abs(n) <= 0.04045
    ? Math.abs(n) / 12.92
    : ((Math.abs(n) + 0.055) / 1.055) ** 2.4);
  const [lr, lg, lb] = [linearize(r), linearize(g), linearize(b)];
  // Linear Display P3 to linear sRGB, both using the D65 white point.
  const channels = [
    1.224940176 * lr - 0.224940176 * lg,
    -0.042056955 * lr + 1.042056955 * lg,
    -0.019637555 * lr - 0.078636046 * lg + 1.098273601 * lb,
  ];
  if (!channels.every(Number.isFinite)) return undefined;
  const clipped = channels.some((n) => n < -1e-7 || n > 1 + 1e-7);
  const encode = (value: number) => {
    const n = clampUnit(value);
    return 255 * (n <= 0.0031308 ? 12.92 * n : 1.055 * n ** (1 / 2.4) - 0.055);
  };
  const [sr, sg, sb] = channels.map(encode) as [number, number, number];
  return {
    value: hex({ r: sr, g: sg, b: sb, a: clampUnit(a) }),
    ...(clipped ? { note: "Display P3 was converted to sRGB and clipped to its gamut." } : {}),
  };
}

function cylindrical(match: RegExpExecArray): NormalizedThemeColor | undefined {
  const [, kind, hue, sat, level, alpha] = match;
  const h = Number.parseFloat(hue!) * (hue!.endsWith("grad") ? 0.9
    : hue!.endsWith("rad") ? 180 / Math.PI : hue!.endsWith("turn") ? 360 : 1);
  const s = clampUnit(unit(sat!));
  const v = clampUnit(unit(level!));
  const a = clampUnit(unit(alpha ?? "1"));
  if (![h, s, v, a].every(Number.isFinite)) return undefined;
  const light = kind!.startsWith("hsb") ? v * (1 - s / 2) : v;
  const saturation = kind!.startsWith("hsl") ? s : light === 0 || light === 1
    ? 0 : (v - light) / Math.min(light, 1 - light);
  const color = parseThemeColor(`hsl(${(h % 360).toFixed(6)}, ${(saturation * 100).toFixed(6)}%, ${(light * 100).toFixed(6)}%, ${a.toFixed(6)})`);
  return color && { value: hex(color) };
}

/** Split delimiters outside quoted strings and CSS function arguments. */
export function* cssSegments(text: string, separators: string) {
  let quote = "";
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "\\") index += 1;
    else if (quote) {
      if (char === quote) quote = "";
    } else if (char === "'" || char === '"') quote = char;
    else if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && separators.includes(char)) {
      yield { value: text.slice(start, index).trim(), delimiter: char };
      start = index + 1;
    }
  }
  yield { value: text.slice(start).trim(), delimiter: "" };
}

function flatColor(raw: string): NormalizedThemeColor | undefined {
  const color = raw.trim().toLowerCase();
  const named = NAMED_COLORS.get(color);
  if (named) return { value: named };
  const p3 = P3.exec(color);
  if (p3) return displayP3(p3);
  for (const pattern of CYLINDRICAL) {
    const match = pattern.exec(color);
    if (match) return cylindrical(match);
  }
  if (/^rgba?\(/u.test(color) || color.startsWith("#")) {
    if (isThemeColorValue(color)) return { value: raw.trim() };
  }
  return undefined;
}

export function normalizeNovaColor(raw: string, key: string): NormalizedThemeColor | undefined {
  const flat = flatColor(raw);
  if (flat) return flat;
  if (!/:background(?:-color)?$/u.test(key)) return undefined;
  const gradient = /^(?:(?:repeating-)?(?:linear|radial|conic)-)?gradient\((.*)\)$/isu.exec(raw.trim());
  if (!gradient) return undefined;
  let first: NormalizedThemeColor | undefined;
  let count = 0;
  for (const { value } of cssSegments(gradient[1]!, ",")) {
    const stop = value.replace(/(?:\s+[+-]?(?:\d*\.)?\d+(?:%|px|deg)?){1,2}$/iu, "");
    const color = flatColor(stop);
    if (color) {
      first ??= color;
      count += 1;
      continue;
    }
    const direction = /^(?:[+-]?(?:\d*\.)?\d+(?:deg|rad|grad|turn)|to (?:top|bottom|left|right)(?: (?:top|bottom|left|right))?|(?:circle|ellipse)(?: at (?:center|[\d.% ]+))?)$/iu;
    if (count === 0 && direction.test(value)) continue;
    if (count > 0 && /^[+-]?(?:\d*\.)?\d+(?:%|px|deg)$/iu.test(value)) continue;
    return undefined;
  }
  return first && count >= 2 ? {
    value: first.value,
    fallback: true,
    note: ["Gradient reduced to its first color stop.", first.note].filter(Boolean).join(" "),
  } : undefined;
}
