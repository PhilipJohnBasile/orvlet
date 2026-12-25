// Scoped text and chart-value edits for the motion document on screen (specs/editable-motion.md).
import { useEffect, useState } from "react";
import type { MotionDocument, MotionOperation } from "@orvlet/shared/motion";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export function MotionEditor({
  document,
  busy,
  onEdit,
}: {
  document: MotionDocument;
  busy: boolean;
  onEdit: (operations: MotionOperation[]) => void;
}) {
  const [elementId, setElementId] = useState("");
  const [text, setText] = useState("");
  const [pointLabel, setPointLabel] = useState("");
  const [pointValue, setPointValue] = useState("");
  const elements = document.scenes.flatMap((scene) => scene.elements);
  const textElements = elements.filter((element) => element.type === "text");
  const chart = elements.find((element) => element.type === "chart");
  const textElement = elements.find((element) => element.id === elementId);

  useEffect(() => {
    setElementId((current) => (elements.some((element) => element.id === current) ? current : textElements[0]?.id ?? ""));
    setPointLabel((current) =>
      chart?.type === "chart" && chart.points.some((point) => point.label === current) ? current : chart?.type === "chart" ? chart.points[0]!.label : "",
    );
    // The editors follow the displayed document.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [document]);
  useEffect(() => {
    setText(textElement?.type === "text" ? textElement.text : "");
  }, [textElement]);

  return (
    <div className="flex flex-wrap items-center gap-1" data-testid="motion-editor">
      <label className="flex items-center gap-1">
        <span className="text-foreground-subtle">Text</span>
        <Select value={elementId} onValueChange={(nextValue) => setElementId(nextValue)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" data-testid="motion-element">
<SelectValue />
</SelectTrigger>
<SelectContent>
          {textElements.map((element) => (
            <SelectItem value={element.id} key={element.id}>
              {element.id}
            </SelectItem>
          ))}
        </SelectContent>
</Select>
      </label>
      <input
        aria-label="Text"
        className="min-w-0 rounded border border-border bg-background px-1 py-0.5 text-ui-xs"
        value={text}
        onChange={(event) => setText(event.target.value)}
        data-testid="motion-text"
      />
      <Button
        size="xs"
        variant="outline"
        disabled={busy || textElement?.type !== "text" || text === textElement.text}
        onClick={() => onEdit([{ op: "setText", elementId, text }])}
        data-testid="motion-apply-text"
      >
        Apply text
      </Button>
      {chart?.type === "chart" ? (
        <>
          <Select value={pointLabel} onValueChange={(nextValue) => setPointLabel(nextValue)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Chart label" data-testid="motion-point">
<SelectValue />
</SelectTrigger>
<SelectContent>
            {chart.points.map((point) => (
              <SelectItem value={point.label} key={point.label}>
                {point.label}
              </SelectItem>
            ))}
          </SelectContent>
</Select>
          <input
            aria-label="Chart value"
            inputMode="decimal"
            className="w-20 rounded border border-border bg-background px-1 py-0.5 text-ui-xs"
            placeholder="Value"
            value={pointValue}
            onChange={(event) => setPointValue(event.target.value)}
            data-testid="motion-point-value"
          />
          <Button
            size="xs"
            variant="outline"
            disabled={busy || pointValue.trim() === "" || !Number.isFinite(Number(pointValue))}
            onClick={() => onEdit([{ op: "setChartPoint", elementId: chart.id, label: pointLabel, value: Number(pointValue) }])}
            data-testid="motion-apply-point"
          >
            Apply value
          </Button>
        </>
      ) : null}
    </div>
  );
}
