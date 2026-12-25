// Bars driven by the active audio spectrum tap (row 2680). Renders nothing without a tap.
import { useEffect, useRef } from "react";
import { SPECTRUM_BARS, useSpectrumTap } from "@/lib/audioSpectrum.js";

export function LiveSpectrum({ className }: { className?: string }) {
  const tap = useSpectrumTap();
  const container = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!tap) return;
    let frame = 0;
    const draw = () => {
      const bars = container.current?.children;
      if (bars) {
        const levels = tap.read();
        for (let i = 0; i < bars.length; i += 1) (bars[i] as HTMLElement).style.height = `${Math.max(8, Math.round((levels[i] ?? 0) * 100))}%`;
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [tap]);
  if (!tap) return null;
  return (
    <span ref={container} aria-hidden data-testid="live-spectrum" className={`inline-flex h-4 items-end gap-px ${className ?? ""}`}>
      {Array.from({ length: SPECTRUM_BARS }, (_, i) => (
        <span key={i} className="w-0.5 rounded-sm bg-current" style={{ height: "8%" }} />
      ))}
    </span>
  );
}
