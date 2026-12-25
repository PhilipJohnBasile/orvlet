/**
 * Changed images in the Review pane (specs/review-and-diff.md, "Image diff"): side by side, swipe
 * and onion skin. Images come from the workspace's Host as base64 and render from data: URLs.
 */
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import type { GitImageDiffResult, GitImageDiffSide } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import {
  IMAGE_DIFF_MODES,
  clampPercent,
  describeImageSide,
  effectiveImageDiffMode,
  imageDataUrl,
  readImageDiffMode,
  storeImageDiffMode,
  swipePercentFromKey,
  swipePercentFromPointer,
  type ImageDiffMode,
} from "@/GitPane/imageDiff.js";

const CHECKERBOARD: CSSProperties = {
  backgroundColor: "var(--color-background)",
  backgroundImage:
    "linear-gradient(45deg, var(--color-border) 25%, transparent 25%), linear-gradient(-45deg, var(--color-border) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, var(--color-border) 75%), linear-gradient(-45deg, transparent 75%, var(--color-border) 75%)",
  backgroundSize: "16px 16px",
  backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0",
};

function ImageSide({ side, role }: { side: GitImageDiffSide | null; role: "before" | "after" }) {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const url = imageDataUrl(side);
  return (
    <figure className="flex min-w-0 flex-1 flex-col gap-1" data-image-diff-side={role}>
      <figcaption className="flex items-center justify-between gap-2 text-ui-xs text-foreground-subtle">
        <span className="font-medium text-foreground">{role === "before" ? "Before" : "After"}</span>
        <span>
          {size ? `${size.width} × ${size.height} · ` : ""}
          {describeImageSide(side, role)}
        </span>
      </figcaption>
      <div className="flex min-h-24 items-center justify-center overflow-hidden rounded-md border border-border" style={CHECKERBOARD}>
        {url ? (
          <img
            src={url}
            alt={role === "before" ? "Before" : "After"}
            className="block max-h-96 max-w-full object-contain"
            onLoad={(event) =>
              setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })
            }
          />
        ) : (
          <span className="px-3 py-6 text-ui-sm text-foreground-subtle">{describeImageSide(side, role)}</span>
        )}
      </div>
    </figure>
  );
}

function SwipeView({ before, after }: { before: string; after: string }) {
  const [percent, setPercent] = useState(50);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const moveTo = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (rect) setPercent(swipePercentFromPointer(event.clientX, rect.left, rect.width));
  };
  return (
    <div
      ref={frameRef}
      data-image-diff-swipe=""
      className="relative mx-auto inline-block max-w-full cursor-ew-resize touch-none overflow-hidden rounded-md border border-border select-none"
      style={CHECKERBOARD}
      onPointerDown={(event) => {
        draggingRef.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        moveTo(event);
      }}
      onPointerMove={(event) => {
        if (draggingRef.current) moveTo(event);
      }}
      onPointerUp={() => {
        draggingRef.current = false;
      }}
    >
      <img src={before} alt="Before" draggable={false} className="block max-h-96 max-w-full object-contain" />
      <img
        src={after}
        alt="After"
        draggable={false}
        className="absolute inset-0 block h-full w-full object-contain"
        style={{ clipPath: `inset(0 ${100 - percent}% 0 0)` }}
      />
      <div
        role="slider"
        tabIndex={0}
        aria-label="Swipe position"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="absolute top-0 bottom-0 w-1 -translate-x-1/2 bg-primary shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        style={{ left: `${percent}%` }}
        onKeyDown={(event) => {
          const next = swipePercentFromKey(percent, event.key);
          if (next === null) return;
          event.preventDefault();
          setPercent(next);
        }}
      />
    </div>
  );
}

/** The absolute pixel difference: the after image blended over the before image with `difference`. */
function DifferenceView({ before, after }: { before: string; after: string }) {
  return (
    <div className="flex justify-center" data-image-diff-difference="">
      <div className="relative inline-block max-w-full overflow-hidden rounded-md border border-border bg-black" style={{ isolation: "isolate" }}>
        <img src={before} alt="Before" className="block max-h-96 max-w-full object-contain" />
        <img
          src={after}
          alt="Difference between before and after"
          className="absolute inset-0 block h-full w-full object-contain"
          style={{ mixBlendMode: "difference" }}
        />
      </div>
    </div>
  );
}

function OnionSkinView({ before, after }: { before: string; after: string }) {
  const [opacity, setOpacity] = useState(50);
  return (
    <div className="flex flex-col items-center gap-2" data-image-diff-onion="">
      <div className="relative inline-block max-w-full overflow-hidden rounded-md border border-border" style={CHECKERBOARD}>
        <img src={before} alt="Before" className="block max-h-96 max-w-full object-contain" />
        <img
          src={after}
          alt="After"
          className="absolute inset-0 block h-full w-full object-contain"
          style={{ opacity: opacity / 100 }}
        />
      </div>
      <label className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
        Before
        <input
          type="range"
          min={0}
          max={100}
          value={opacity}
          aria-label="After image opacity"
          onChange={(event) => setOpacity(clampPercent(Number(event.target.value)))}
        />
        After
      </label>
    </div>
  );
}

export function ImageDiffView({
  result,
  mode,
  onModeChange,
}: {
  result: GitImageDiffResult;
  mode: ImageDiffMode;
  onModeChange: (mode: ImageDiffMode) => void;
}) {
  const effective = effectiveImageDiffMode(mode, result.before, result.after);
  const beforeUrl = imageDataUrl(result.before);
  const afterUrl = imageDataUrl(result.after);
  const bothImages = Boolean(beforeUrl && afterUrl);
  return (
    <div className="space-y-2 px-4 py-3" data-testid="git-pane-image-diff" data-image-diff-mode={effective}>
      <div role="radiogroup" aria-label="Image comparison" className="flex items-center gap-1">
        {IMAGE_DIFF_MODES.map((entry) => {
          const disabled = entry.id !== "side-by-side" && !bothImages;
          return (
            <button
              key={entry.id}
              type="button"
              role="radio"
              aria-checked={effective === entry.id}
              disabled={disabled}
              className={cn(
                "rounded-md px-2 py-0.5 text-ui-xs text-foreground-subtle hover:bg-hover disabled:opacity-50",
                effective === entry.id && "bg-selected text-foreground",
              )}
              onClick={() => onModeChange(entry.id)}
            >
              {entry.label}
            </button>
          );
        })}
      </div>
      {effective === "swipe" && beforeUrl && afterUrl ? (
        <div className="flex justify-center">
          <SwipeView before={beforeUrl} after={afterUrl} />
        </div>
      ) : effective === "difference" && beforeUrl && afterUrl ? (
        <DifferenceView before={beforeUrl} after={afterUrl} />
      ) : effective === "onion-skin" && beforeUrl && afterUrl ? (
        <OnionSkinView before={beforeUrl} after={afterUrl} />
      ) : (
        <div className="flex flex-wrap gap-3">
          <ImageSide side={result.before} role="before" />
          <ImageSide side={result.after} role="after" />
        </div>
      )}
    </div>
  );
}

/** Loads the image pair from the Host when the card is expanded. */
export function GitPaneImageDiff({ load }: { load: () => Promise<GitImageDiffResult> }) {
  const [result, setResult] = useState<GitImageDiffResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<ImageDiffMode>(() => readImageDiffMode());
  useEffect(() => {
    let cancelled = false;
    load()
      .then((next) => {
        if (!cancelled) setResult(next);
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : String(loadError));
      });
    return () => {
      cancelled = true;
    };
  }, [load]);
  if (error || result?.error) {
    return <div className="px-4 py-3 text-ui-base text-foreground-subtle">{error ?? result?.error}</div>;
  }
  if (!result) {
    return <div className="px-4 py-3 text-ui-base text-foreground-subtle">Loading images…</div>;
  }
  return (
    <ImageDiffView
      result={result}
      mode={mode}
      onModeChange={(next) => {
        setMode(next);
        storeImageDiffMode(next);
      }}
    />
  );
}
