/**
 * Model library → 3D: opens a 3D Gaussian Splatting PLY file (for example one idol wrote, row 2716,
 * specs/native-idol-image-to-splat-row2716.md, "Viewer") and draws it as depth-sorted discs on a canvas. The file
 * is read in the renderer from the user's own pick; nothing is uploaded or sent to Main.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { projectSplats, readSplatPly, SPLAT_PLY_MAX_BYTES, type SplatCloud } from "@orvlet/shared";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

export function SplatCanvas({ cloud, name }: { cloud: SplatCloud; name: string }) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [yaw, setYaw] = useState(0.6);
  const [pitch, setPitch] = useState(0.3);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const width = 480;
  const height = 360;
  const discs = useMemo(() => projectSplats(cloud, { width, height, yaw, pitch }), [cloud, yaw, pitch]);
  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    context.fillStyle = "#101014";
    context.fillRect(0, 0, width, height);
    for (const disc of discs) {
      context.beginPath();
      context.arc(disc.x, disc.y, disc.radius, 0, Math.PI * 2);
      context.fillStyle = disc.fill;
      context.fill();
    }
  }, [discs]);
  return (
    <div className="space-y-1">
      <canvas
        ref={canvas}
        width={width}
        height={height}
        className="max-w-full cursor-grab rounded-md border border-border"
        data-testid="splat-viewer"
        data-points={cloud.count}
        data-drawn={discs.length}
        aria-label={`Gaussian splat view of ${name}`}
        onPointerDown={(event) => {
          drag.current = { x: event.clientX, y: event.clientY };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!drag.current) return;
          const dx = event.clientX - drag.current.x;
          const dy = event.clientY - drag.current.y;
          drag.current = { x: event.clientX, y: event.clientY };
          setYaw((value) => value + dx * 0.01);
          setPitch((value) => Math.max(-1.4, Math.min(1.4, value + dy * 0.01)));
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
      />
      <p className="text-ui-xs text-foreground-subtle" data-testid="splat-viewer-summary">
        {name}: {cloud.count.toLocaleString("en-US")} Gaussians
        {discs.length < cloud.count ? `, the ${discs.length.toLocaleString("en-US")} most opaque drawn` : ""}. Drag to turn.
      </p>
    </div>
  );
}

export function SplatFileCard() {
  const [shown, setShown] = useState<{ name: string; cloud: SplatCloud } | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <SettingsGroupCard>
      <div className="space-y-3 p-4" data-testid="splat-file-card">
        <h3 className="text-ui-sm font-medium text-foreground">Gaussian splat files</h3>
        <p className="text-ui-sm text-foreground-subtle">
          Open a 3D Gaussian Splatting .ply file, for example one made by idol from a photo, to turn it around here.
        </p>
        <input
          type="file"
          accept=".ply"
          aria-label="Open a splat file"
          data-testid="splat-file-input"
          className="text-ui-sm"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (!file) return;
            if (file.size > SPLAT_PLY_MAX_BYTES) {
              setError(`${file.name} is over ${SPLAT_PLY_MAX_BYTES / 1024 / 1024} MB.`);
              return;
            }
            void file.arrayBuffer().then(
              (buffer) => {
                try {
                  setShown({ name: file.name, cloud: readSplatPly(new Uint8Array(buffer)) });
                  setError(null);
                } catch (readError) {
                  setShown(null);
                  setError(`${file.name} could not be opened: ${readError instanceof Error ? readError.message : String(readError)}`);
                }
              },
              () => setError(`${file.name} could not be read.`),
            );
          }}
        />
        {error ? (
          <p className="text-ui-sm text-destructive" role="alert" data-testid="splat-file-error">
            {error}
          </p>
        ) : null}
        {shown ? <SplatCanvas cloud={shown.cloud} name={shown.name} /> : null}
      </div>
    </SettingsGroupCard>
  );
}
