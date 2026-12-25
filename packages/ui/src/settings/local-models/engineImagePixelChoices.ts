import { ORVLET_ENGINE_IMAGE_MAX_PIXELS_DEFAULT } from "@orvlet/shared/orvlet-engine";

/** The choices offered for the per-image ceiling, in pixels. Each is inside the engine's accepted range. */
export const ENGINE_IMAGE_PIXEL_CHOICES = [
  { pixels: 262_144, label: "0.25 MP (~512 × 512)" },
  { pixels: 524_288, label: "0.5 MP (~724 × 724)" },
  { pixels: ORVLET_ENGINE_IMAGE_MAX_PIXELS_DEFAULT, label: "1 MP (default, ~1024 × 1024)" },
  { pixels: 2_097_152, label: "2 MP (~1448 × 1448)" },
  { pixels: 4_194_304, label: "4 MP (most image tokens)" },
] as const;

/** The saved ceiling as a select value; a saved number between the choices is shown as the nearest lower one. */
export function imagePixelChoiceValue(saved: number | undefined): string {
  const pixels = typeof saved === "number" && Number.isFinite(saved) ? saved : ORVLET_ENGINE_IMAGE_MAX_PIXELS_DEFAULT;
  const choice = [...ENGINE_IMAGE_PIXEL_CHOICES].reverse().find((item) => item.pixels <= pixels) ?? ENGINE_IMAGE_PIXEL_CHOICES[0];
  return String(choice.pixels);
}
