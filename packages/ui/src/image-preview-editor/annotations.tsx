import {
  getAnnotationBounds,
  normalizeRect,
  type Annotation,
} from "./geometry.js";

const MAX_EXPORT_PIXELS = 32_000_000;
const REDACTION_COLOR = "#0f1117";

export function AnnotationShape({ annotation }: { annotation: Annotation }) {
  const { points, tool, color, width, text } = annotation;
  const start = points[0];
  const end = points.at(-1);
  if (!start || !end) return null;
  const rect = normalizeRect(start, end);

  if (tool === "redact") {
    return (
      <g data-redact-rect="">
        <rect
          x={rect.x}
          y={rect.y}
          width={Math.max(1, rect.width)}
          height={Math.max(1, rect.height)}
          fill="rgba(15, 17, 23, 0.88)"
          stroke="rgba(244, 244, 245, 0.72)"
          strokeWidth={Math.max(1, width * 0.6)}
          strokeDasharray="6 4"
        />
      </g>
    );
  }
  if (tool === "text") {
    return (
      <text
        x={start.x}
        y={start.y}
        fill={color}
        stroke="none"
        fontFamily="sans-serif"
        fontSize={width * 6}
        dominantBaseline="hanging"
      >
        {text}
      </text>
    );
  }
  if (tool === "rectangle") {
    return <rect x={rect.x} y={rect.y} width={rect.width} height={rect.height} />;
  }
  if (tool === "ellipse") {
    return (
      <ellipse
        cx={rect.x + rect.width / 2}
        cy={rect.y + rect.height / 2}
        rx={rect.width / 2}
        ry={rect.height / 2}
      />
    );
  }
  if (tool === "arrow") {
    const angle = Math.atan2(end.y - start.y, end.x - start.x);
    const headLength = width * 4;
    const x1 = end.x - headLength * Math.cos(angle - 0.5);
    const y1 = end.y - headLength * Math.sin(angle - 0.5);
    const x2 = end.x - headLength * Math.cos(angle + 0.5);
    const y2 = end.y - headLength * Math.sin(angle + 0.5);
    return (
      <path d={`M${start.x},${start.y} L${end.x},${end.y} M${x1},${y1} L${end.x},${end.y} L${x2},${y2}`} />
    );
  }
  if (points.length === 1) {
    return <circle cx={start.x} cy={start.y} r={width / 2} fill={color} stroke="none" />;
  }
  return <polyline points={points.map((point) => `${point.x},${point.y}`).join(" ")} />;
}

export function AnnotationLayer({
  annotations,
  selected,
}: {
  annotations: readonly Annotation[];
  selected: string | null;
}) {
  return (
    <>
      {annotations.map((annotation) => {
        const bounds = selected === annotation.id ? getAnnotationBounds(annotation) : null;
        return (
          <g
            key={annotation.id}
            data-annotation-id={annotation.id}
            data-annotation-tool={annotation.tool}
            stroke={annotation.color}
            fill="none"
            strokeWidth={annotation.width}
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ pointerEvents: "visiblePainted" }}
          >
            <AnnotationShape annotation={annotation} />
            {bounds ? (
              <rect
                data-selection=""
                x={bounds.x}
                y={bounds.y}
                width={bounds.width}
                height={bounds.height}
                stroke="currentColor"
                strokeDasharray="4 4"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
                pointerEvents="none"
              />
            ) : null}
          </g>
        );
      })}
    </>
  );
}

/**
 * Covers every redacted region with a solid opaque block, rounded outward to whole pixels. A mosaic
 * is not used: averaged tiles still carry enough signal to reconstruct text such as keys.
 */
export function applyRedactionsToCanvas(
  context: Pick<CanvasRenderingContext2D, "save" | "restore" | "fillRect" | "fillStyle">,
  annotations: readonly Annotation[],
): void {
  context.save();
  context.fillStyle = REDACTION_COLOR;
  for (const { tool, points } of annotations) {
    if (tool !== "redact" || points.length < 2) continue;
    const rect = normalizeRect(points[0]!, points.at(-1)!);
    const x = Math.floor(rect.x);
    const y = Math.floor(rect.y);
    context.fillRect(x, y, Math.ceil(rect.x + rect.width) - x, Math.ceil(rect.y + rect.height) - y);
  }
  context.restore();
}

/**
 * Rasterizes the original image at natural pixel resolution, covers redacted
 * regions with solid blocks first, composites vector annotations (excluding selection chrome and preview
 * redaction outlines), and returns an edited PNG File.
 */
export async function exportAnnotatedImage(
  image: HTMLImageElement,
  overlay: SVGSVGElement,
  filename: string,
  annotations: readonly Annotation[] = [],
): Promise<File> {
  if (
    !image.naturalWidth ||
    !image.naturalHeight ||
    image.naturalWidth * image.naturalHeight > MAX_EXPORT_PIXELS
  ) {
    throw new Error("Image dimensions exceed the export limit");
  }
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas unavailable");

  context.drawImage(image, 0, 0);
  applyRedactionsToCanvas(context, annotations);

  const clone = overlay.cloneNode(true) as SVGSVGElement;
  clone.querySelectorAll("[data-selection],[data-redact-rect]").forEach((element) => element.remove());
  clone.setAttribute("width", String(canvas.width));
  clone.setAttribute("height", String(canvas.height));
  clone.removeAttribute("class");
  clone.removeAttribute("style");

  const hasNonRedactAnnotations =
    annotations.length === 0 || annotations.some((annotation) => annotation.tool !== "redact");
  if (hasNonRedactAnnotations) {
    const svgBlob = new Blob([new XMLSerializer().serializeToString(clone)], {
      type: "image/svg+xml",
    });
    const url = URL.createObjectURL(svgBlob);
    try {
      const layer = new Image();
      layer.src = url;
      await layer.decode();
      context.drawImage(layer, 0, 0);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (value) => (value ? resolve(value) : reject(new Error("PNG export failed"))),
      "image/png",
    ),
  );
  const base =
    filename
      .replace(/\.[a-z0-9]+$/iu, "")
      .replace(/[<>:"/\\|?*\p{Cc}]/gu, "-")
      .slice(0, 80) || "image";
  return new File([blob], `${base}-edited.png`, { type: "image/png" });
}
