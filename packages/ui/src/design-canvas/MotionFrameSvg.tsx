// SVG drawing of one evaluated motion frame (specs/editable-motion.md, "Interface").
import { chartGeometry, type MotionFrame, type ResolvedElement } from "@orvlet/shared/motion";

export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)} s`;
}

export function MotionFrameSvg({
  frame,
  images,
}: {
  frame: MotionFrame;
  images: Record<string, string>;
}) {
  const draw = (element: ResolvedElement) => {
    const w = element.w * element.scale;
    const h = element.h * element.scale;
    const x = element.x + (element.w - w) / 2;
    const y = element.y + (element.h - h) / 2;
    if (element.type === "shape")
      return element.shape === "rect" ? (
        <rect key={element.id} x={x} y={y} width={w} height={h} fill={element.fill} opacity={element.opacity} />
      ) : (
        <ellipse key={element.id} cx={x + w / 2} cy={y + h / 2} rx={w / 2} ry={h / 2} fill={element.fill} opacity={element.opacity} />
      );
    if (element.type === "text") {
      const visible = element.text.slice(0, Math.ceil(element.text.length * element.progress));
      const size = element.fontSize * element.scale;
      return (
        <text
          key={element.id}
          x={element.align === "center" ? x + w / 2 : x}
          y={y + size}
          fontSize={size}
          fill={element.color}
          opacity={element.opacity}
          textAnchor={element.align === "center" ? "middle" : "start"}
          fontFamily="system-ui, sans-serif"
        >
          {visible}
        </text>
      );
    }
    if (element.type === "image") {
      const href = images[element.assetId];
      return href ? <image key={element.id} href={href} x={x} y={y} width={w} height={h} opacity={element.opacity} preserveAspectRatio="xMidYMid meet" /> : null;
    }
    const geometry = chartGeometry({ ...element, x, y, w, h });
    return (
      <g key={element.id} opacity={element.opacity} fontFamily="system-ui, sans-serif" fontSize={12} fill={element.textColor}>
        {element.title ? <text x={x + 8} y={geometry.titleY + 14} fontSize={16}>{element.title}</text> : null}
        <line x1={geometry.plot.x} x2={geometry.plot.x + geometry.plot.w} y1={geometry.baselineY} y2={geometry.baselineY} stroke={element.textColor} />
        {geometry.bars.map((bar) => (
          <g key={bar.label}>
            <rect x={bar.x} y={bar.y} width={bar.w} height={bar.h} fill={element.color} />
            {element.progress >= 1 ? <text x={bar.x + bar.w / 2} y={bar.y - 4} textAnchor="middle">{bar.valueText}</text> : null}
            <text x={bar.x + bar.w / 2} y={geometry.plot.y + geometry.plot.h + 16} textAnchor="middle">{bar.label}</text>
          </g>
        ))}
        {geometry.line.length > 1 ? (
          <polyline points={geometry.line.map((point) => `${point.x},${point.y}`).join(" ")} fill="none" stroke={element.color} strokeWidth={2} />
        ) : null}
        {geometry.line.map((point) => (
          <g key={point.label}>
            <circle cx={point.x} cy={point.y} r={3} fill={element.color} />
            <text x={point.x} y={geometry.plot.y + geometry.plot.h + 16} textAnchor="middle">{point.label}</text>
          </g>
        ))}
      </g>
    );
  };
  return (
    <svg
      viewBox={`0 0 ${frame.width} ${frame.height}`}
      className="h-auto w-full max-w-[640px] rounded border border-border"
      role="img"
      aria-label={`Animation frame at ${seconds(frame.timeMs)}, scene ${frame.sceneIndex + 1}`}
      data-testid="motion-frame"
      data-time-ms={frame.timeMs}
      data-scene-id={frame.sceneId}
    >
      <rect width={frame.width} height={frame.height} fill={frame.background} />
      {frame.elements.map(draw)}
    </svg>
  );
}

