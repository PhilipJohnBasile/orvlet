import type { TasteReplyAttribution } from "@orvlet/shared";
import { ChevronRightIcon, SparklesIcon } from "lucide-react";
import { quietRowChevronClass, quietRowClass, quietRowIconClass } from "@/components/ui/quiet-row.js";
import { cn } from "@/components/lib/utils.js";

export function ReplyTasteAttribution({ attribution }: { attribution?: TasteReplyAttribution }) {
  return <details data-testid="reply-taste-attribution" className="group/taste mt-1.5 text-ui-sm text-foreground-subtle">
    <summary className={cn(quietRowClass, "cursor-pointer list-none [&::-webkit-details-marker]:hidden")}>
      <SparklesIcon aria-hidden className={quietRowIconClass} />
      <span>Coding preferences{attribution?.preferences.length ? ` · ${attribution.preferences.length}` : ""}</span>
      <ChevronRightIcon aria-hidden className={cn(quietRowChevronClass, "group-open/taste:rotate-90")} />
    </summary>
    <div className="my-1 ml-2 space-y-1 border-l border-border pl-4">
    {!attribution ? <p>Attribution was not recorded for this reply.</p> : <>
      {attribution.preferences.length ? <ul>{attribution.preferences.map((preference) => <li key={preference.id} data-preference-id={preference.id}>{preference.text} <span>({preference.id})</span></li>)}</ul> : <p>{attribution.source === "external-agent" ? "No Orvlet coding-taste instructions were sent to this external agent." : "No coding-taste preferences were contributed to this reply."}</p>}
      <p className="break-all">Instruction receipt: {attribution.instructionHash}</p>
      <p>This records request instructions, not whether the model followed them.</p>
    </>}
    </div>
  </details>;
}
