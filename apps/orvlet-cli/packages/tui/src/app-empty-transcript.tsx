import { useTerminalDimensions } from "@mbears/opentui-react";
import React from "react";
import { palette } from "./app-model.js";
import { ShimmerText, useShimmerFrame } from "./app-motion.js";
import { buildTuiBanner, ORVLET_BLOCK_LOGO, type TuiBannerLine } from "./app-retro-banner.js";
import { activeTuiLook, activeTuiLookChrome, type TuiColor } from "./theme/index.js";

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

const EMPTY_TRANSCRIPT_LOGO_MIN_HEIGHT = ORVLET_BLOCK_LOGO.length;

/**
 * The empty-transcript logo. The classic look keeps the shimmering block logo; retro and plain
 * draw the static splash banner (specs/tui-retro-look.md). `width`/`height` choose the banner
 * variant; without them the full banner is drawn.
 */
export function EmptyTranscriptLogo({
  animated = false,
  width,
  height,
}: {
  animated?: boolean;
  width?: number;
  height?: number;
} = {}): React.ReactElement {
  const look = activeTuiLook();
  if (look.look !== "classic") {
    return renderBanner(buildTuiBanner({ look, chrome: activeTuiLookChrome(), width, height }));
  }
  if (animated && look.colored) {
    return h(AnimatedEmptyTranscriptLogo);
  }
  return renderLogoContent({ animated: false });
}

/** The logo sized to the terminal; only inside a renderer. */
export function SizedEmptyTranscriptLogo({ animated = false }: { animated?: boolean }): React.ReactElement {
  const { width, height } = useTerminalDimensions();
  return h(EmptyTranscriptLogo, { animated, width, height });
}

function AnimatedEmptyTranscriptLogo(): React.ReactElement {
  const frameMs = useShimmerFrame(true);
  return renderLogoContent({ animated: true, frameMs });
}

function logoBox(lines: React.ReactElement[], minHeight: number): React.ReactElement {
  return h(
    "box",
    {
      style: {
        alignItems: "center",
        flexDirection: "column",
        flexGrow: 1,
        justifyContent: "center",
        minHeight,
        width: "100%",
      },
    },
    ...lines,
  );
}

function renderLogoContent(input: { animated: boolean; frameMs?: number }): React.ReactElement {
  const lines = ORVLET_BLOCK_LOGO.map((line, index) =>
    renderLogoText({
      animated: input.animated,
      baseColor: palette.accent,
      frameMs: input.frameMs,
      key: `orvlet-logo-${index}`,
      text: line,
    }),
  );
  return logoBox(lines, EMPTY_TRANSCRIPT_LOGO_MIN_HEIGHT);
}

/** Static by design — BBS banners do not shimmer, and a static banner costs no timer. */
function renderBanner(lines: readonly TuiBannerLine[]): React.ReactElement {
  return logoBox(
    lines.map((line, index) =>
      h(
        "text",
        { key: `banner-${index}` },
        ...line.map((segment, segmentIndex) =>
          h("span", { key: `s-${segmentIndex}`, ...(segment.fg ? { style: { fg: segment.fg } } : {}) }, segment.text),
        ),
      ),
    ),
    lines.length,
  );
}

function renderLogoText(input: {
  animated: boolean;
  baseColor: TuiColor;
  frameMs?: number;
  key: string;
  text: string;
}): React.ReactElement {
  if (!input.animated) {
    return h("text", { key: input.key, style: { fg: input.baseColor } }, input.text);
  }
  return h(ShimmerText, {
    animated: true,
    baseColor: input.baseColor,
    frameMs: input.frameMs,
    highlightColor: palette.text,
    key: input.key,
    text: input.text,
  });
}
