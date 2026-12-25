import { useState } from "react";
import type { JsonSchemaObject } from "@orvlet/shared/run-output";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { OutputSchemaField, parseOutputSchemaField } from "@/components/OutputSchemaField.js";

export function ComposerOutputSchemaDialog({
  schema,
  onApply,
  onClose,
}: {
  schema: JsonSchemaObject | null;
  onApply: (schema: JsonSchemaObject | null) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState(() => schema ? JSON.stringify(schema, null, 2) : "");
  const [problem, setProblem] = useState<string>();
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader><DialogTitle>Output schema</DialogTitle></DialogHeader>
        <OutputSchemaField
          value={text}
          onChange={(value) => { setText(value); setProblem(undefined); }}
          problem={problem}
          testId="composer-output-schema-input"
        />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="button" data-testid="composer-output-schema-apply" onClick={() => {
            const parsed = parseOutputSchemaField(text);
            if (parsed.problem) {
              setProblem(parsed.problem);
              return;
            }
            onApply(parsed.schema ?? null);
          }}>Apply</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
