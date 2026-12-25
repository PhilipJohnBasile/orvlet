// Element feedback (specs/element-feedback.md): HTML/SVG artifacts as their elements with an id,
// and audio/video files as a player with a time range and timeline markers for the comments.
// Choosing an element or a time range only proposes a comment target.
import { useRef, useState } from "react";
import {
  buildMarkupElementTarget,
  buildTimeRangeTarget,
  elementTargetLabel,
  formatMediaTime,
  type ElementSnapshot,
  type ElementTarget,
  type TimeRangeElementTarget,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import type { ElementComment } from "@/lib/elementFeedback.js";

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

export function MarkupElements({
  snapshot,
  comments,
  onChoose,
}: {
  snapshot: ElementSnapshot;
  comments: readonly ElementComment[];
  onChoose: (build: () => ElementTarget) => void;
}) {
  const commented = new Set(comments.flatMap((comment) => (comment.anchor.target.type === "markupElement" ? [comment.anchor.target.elementId] : [])));
  const elements = snapshot.elements ?? [];
  const markup = snapshot.markup;
  return (
    <div className="space-y-3">
      {markup?.mediaType === "image/svg+xml" ? (
        <img
          src={`data:image/svg+xml;base64,${toBase64(markup.source)}`}
          alt="Preview of the SVG file"
          className="block max-h-[20rem] max-w-full rounded-lg border border-border bg-card"
          data-testid="element-feedback-markup-preview"
        />
      ) : markup ? (
        <iframe
          title="Preview of the HTML file (scripts do not run)"
          sandbox=""
          srcDoc={markup.source}
          className="h-[20rem] w-full rounded-lg border border-border bg-white"
          data-testid="element-feedback-markup-preview"
        />
      ) : null}
      <section className="space-y-1" aria-label="Elements with an id" data-testid="element-feedback-markup-elements">
        <h3 className="text-ui-sm font-medium text-foreground">{`Elements with an id (${elements.length})`}</h3>
        {elements.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">This file has no elements with an id. Give the elements you want to comment on an id.</p>
        ) : null}
        <ul className="space-y-1">
          {elements.map((element, index) => {
            const label = `#${element.id} <${element.tag}>`;
            return (
              <li key={`${element.id}-${index}`}>
                <button
                  type="button"
                  aria-label={`${label}${element.text ? `: ${element.text}` : ""}`}
                  data-testid="element-feedback-markup-element"
                  data-element-id={element.id}
                  className={`flex w-full items-start gap-2 rounded-md px-2 py-1 text-left text-ui-base outline-none hover:bg-menu-hover focus-visible:ring-2 focus-visible:ring-input-border-focused ${
                    commented.has(element.id) ? "bg-surface-hover" : ""
                  }`}
                  onClick={() => onChoose(() => buildMarkupElementTarget(snapshot, element.id))}
                >
                  <span className="shrink-0 font-mono text-ui-sm text-foreground-subtle">{label}</span>
                  <span className="min-w-0 flex-1 truncate text-foreground">{element.text || "(no text)"}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}

const seconds = (ms: number) => Math.round(ms / 100) / 10;

export function MediaElements({
  snapshot,
  comments,
  onChoose,
}: {
  snapshot: ElementSnapshot;
  comments: readonly ElementComment[];
  onChoose: (build: () => ElementTarget) => void;
}) {
  const media = snapshot.media;
  const playerRef = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [playerDurationMs, setPlayerDurationMs] = useState(0);
  const [range, setRange] = useState({ startMs: 0, endMs: 0 });
  const durationMs = media?.durationMs || playerDurationMs;
  const ranges = comments.flatMap((comment) => (comment.anchor.target.type === "timeRange" ? [{ comment, target: comment.anchor.target }] : []));
  const now = () => Math.round((playerRef.current?.currentTime ?? 0) * 1000);
  const timeField = (key: "startMs" | "endMs", label: string) => (
    <label className="flex items-center gap-1 text-ui-sm text-foreground-subtle">
      {label}
      <Input
        type="number"
        min={0}
        step={0.1}
        value={seconds(range[key])}
        className="h-7 w-20 text-ui-sm"
        data-testid={`element-feedback-time-${key === "startMs" ? "start" : "end"}`}
        onChange={(event) => {
          const value = Math.max(0, Number(event.target.value) || 0) * 1000;
          setRange((current) => ({ ...current, [key]: Math.round(value) }));
        }}
      />
      s
    </label>
  );
  const percent = (ms: number) => (durationMs > 0 ? Math.min(100, Math.max(0, (ms / durationMs) * 100)) : 0);
  const marker = (target: TimeRangeElementTarget) => ({ left: percent(target.startMs), width: Math.max(0.5, percent(target.endMs) - percent(target.startMs)) });
  const src = media?.previewBase64 ? `data:${media.mediaType};base64,${media.previewBase64}` : undefined;
  const video = media?.mediaType.startsWith("video/");
  return (
    <section className="space-y-2" aria-label="Media">
      {src ? (
        video ? (
          <video
            ref={playerRef}
            src={src}
            controls
            preload="metadata"
            className="block max-h-[24rem] max-w-full rounded-lg border border-border"
            data-testid="element-feedback-player"
            aria-label="The video to comment on"
            onLoadedMetadata={(event) => setPlayerDurationMs(Math.round((event.currentTarget.duration || 0) * 1000))}
          />
        ) : (
          <audio
            ref={playerRef}
            src={src}
            controls
            preload="metadata"
            className="block w-full"
            data-testid="element-feedback-player"
            aria-label="The audio to comment on"
            onLoadedMetadata={(event) => setPlayerDurationMs(Math.round((event.currentTarget.duration || 0) * 1000))}
          />
        )
      ) : (
        <p className="text-ui-sm text-foreground-subtle">The file is too large to play here; set the time range with the fields.</p>
      )}
      <div
        role="group"
        aria-label={`Timeline, ${formatMediaTime(durationMs)}, ${ranges.length === 1 ? "1 comment" : `${ranges.length} comments`}`}
        className="relative h-6 rounded-md border border-border bg-surface-hover"
        data-testid="element-feedback-timeline"
        data-duration-ms={durationMs}
      >
        {ranges.map(({ comment, target }) => {
          const position = marker(target);
          return (
            <button
              key={comment.id}
              type="button"
              aria-label={`Comment at ${elementTargetLabel(target)}: ${comment.body}`}
              data-testid="element-feedback-marker"
              data-comment-id={comment.id}
              data-left={position.left.toFixed(2)}
              data-width={position.width.toFixed(2)}
              className="absolute top-0.5 h-4 rounded-sm bg-primary/60 outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
              style={{ left: `${position.left}%`, width: `${position.width}%` }}
              onClick={() => {
                if (playerRef.current) playerRef.current.currentTime = target.startMs / 1000;
                setRange({ startMs: target.startMs, endMs: target.endMs });
              }}
            />
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {timeField("startMs", "Start")}
        <Button type="button" size="xs" variant="outline" data-testid="element-feedback-time-start-now" onClick={() => setRange((current) => ({ ...current, startMs: now() }))}>
          Start at current time
        </Button>
        {timeField("endMs", "End")}
        <Button type="button" size="xs" variant="outline" data-testid="element-feedback-time-end-now" onClick={() => setRange((current) => ({ ...current, endMs: now() }))}>
          End at current time
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="element-feedback-comment-time"
          onClick={() =>
            onChoose(() => {
              const target = buildTimeRangeTarget(snapshot, range);
              return media?.durationMs ? target : { ...target, durationMs: 0 };
            })
          }
        >
          Comment on time range
        </Button>
        <span className="text-ui-sm text-foreground-subtle">{`Length ${formatMediaTime(durationMs)}`}</span>
      </div>
    </section>
  );
}
