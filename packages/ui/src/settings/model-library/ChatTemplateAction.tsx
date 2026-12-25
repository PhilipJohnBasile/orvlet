import { useState } from "react";
import type { OrvletEngineModel } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { ChatTemplateEditor } from "./ChatTemplateEditor.js";

/** The Library row owns only the action; this component owns the temporary editor dialog. */
export function ChatTemplateAction({
  model,
  onChanged,
}: {
  model: OrvletEngineModel;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  if (model.kind !== "chat") return null;
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Edit chat template
      </Button>
      {open ? (
        <ChatTemplateEditor model={model} onClose={() => setOpen(false)} onChanged={onChanged} />
      ) : null}
    </>
  );
}
