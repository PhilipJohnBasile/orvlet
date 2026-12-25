// A QR code drawn with `@/lib/qrCode.ts` (no dependency): remote control pairing and the WeChat
// login of a messaging channel (specs/messaging-channels.md, "WeChat and Feishu").
import { useMemo } from "react";
import { encodeQrCode } from "@/lib/qrCode.js";
import { logger } from "@/logger.js";

export function QrCodeImage({ text, label, testId }: { text: string; label: string; testId?: string }) {
  const path = useMemo(() => {
    try {
      const modules = encodeQrCode(text);
      let d = "";
      modules.forEach((row, y) =>
        row.forEach((dark, x) => {
          if (dark) d += `M${x + 4} ${y + 4}h1v1h-1z`;
        }),
      );
      return { d, size: modules.length + 8 };
    } catch (error) {
      logger.warn("[qr-code] encoding failed", error);
      return null;
    }
  }, [text]);
  if (!path) return null;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${path.size} ${path.size}`}
      className="size-48 rounded-md bg-white"
      shapeRendering="crispEdges"
      data-testid={testId}
    >
      <path d={path.d} fill="#000" />
    </svg>
  );
}
