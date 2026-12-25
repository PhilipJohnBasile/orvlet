// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2716: the 3D Gaussian-splat preview. A PLY is parsed once and drawn as a coloured point cloud;
// drag rotates, the wheel zooms. No network, no shader and no model: the file bytes are all it reads.
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { parsePlySplat, paintSplatFrame } from "@/lib/plySplat.js";

interface SplatPreviewContentProps {
  bytes: Uint8Array;
  title: string;
  loading: boolean;
  error: string | null;
}

export function SplatPreviewContent({ bytes, title, loading, error }: SplatPreviewContentProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [rotationX, setRotationX] = useState(0.12);
  const [rotationY, setRotationY] = useState(-1.24);
  const [zoom, setZoom] = useState(1);
  const drag = useRef<{ x: number; y: number } | null>(null);

  const parsed = useMemo(() => {
    try {
      return { cloud: parsePlySplat(bytes) };
    } catch (parseError) {
      return { error: parseError instanceof Error ? parseError.message : String(parseError) };
    }
  }, [bytes]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const cloud = "cloud" in parsed ? parsed.cloud : undefined;
    if (!canvas || !cloud) return;
    const width = Math.max(1, Math.floor(canvas.clientWidth));
    const height = Math.max(1, Math.floor(canvas.clientHeight));
    const ratio = Math.min(2, canvas.ownerDocument.defaultView?.devicePixelRatio || 1, Math.sqrt(8_000_000 / (width * height)));
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    const context = canvas.getContext("2d");
    if (!context) return;
    const pixels = context.createImageData(canvas.width, canvas.height);
    paintSplatFrame(cloud, { rotationX, rotationY, zoom: zoom * 1.84, width: canvas.width, height: canvas.height, ratio }, pixels.data);
    context.putImageData(pixels, 0, 0);
  }, [parsed, rotationX, rotationY, zoom]);

  useEffect(() => {
    draw();
  }, [draw, loading, error]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [draw, loading, error]);

  const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    drag.current = { x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    const last = drag.current;
    if (!last) return;
    drag.current = { x: event.clientX, y: event.clientY };
    setRotationY((value) => value + (event.clientX - last.x) * 0.01);
    setRotationX((value) => Math.max(-1.5, Math.min(1.5, value + (event.clientY - last.y) * 0.01)));
  };
  const onPointerUp = (event: PointerEvent<HTMLCanvasElement>) => {
    drag.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
  };

  if (loading) return <div className="p-3 text-ui-base text-foreground-subtle">Loading {title}…</div>;
  if (error) return <div className="p-3 text-ui-base text-destructive" role="alert">{error}</div>;
  if ("error" in parsed) return <div className="p-3 text-ui-base text-destructive" role="alert">{parsed.error}</div>;

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="splat-preview">
      <canvas
        ref={canvasRef}
        aria-label={`3D Gaussian splat: ${title}`}
        className="h-full min-h-0 w-full flex-1 cursor-grab touch-none active:cursor-grabbing"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onWheel={(event) => {
          event.preventDefault();
          setZoom((value) => Math.max(0.25, Math.min(8, value * Math.exp(-event.deltaY * 0.001))));
        }}
      />
      <div className="flex items-center justify-between border-t border-border px-3 py-1.5 text-ui-sm text-foreground-subtle">
        <span>{parsed.cloud.count.toLocaleString()} of {parsed.cloud.total.toLocaleString()} points</span>
        <span>Drag to rotate · scroll to zoom · {Math.round(zoom * 100)}%</span>
      </div>
    </div>
  );
}
