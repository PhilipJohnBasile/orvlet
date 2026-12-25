import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useExternalAgentTaskOptions, type ExternalAgentOptionsDispatch } from "./useExternalAgentTaskOptions.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";
type TaskOptionsProps = { workspaceKey: string; sessionId: string | null; agentId: string; disabled?: boolean; dispatch: ExternalAgentOptionsDispatch; createDraft?: (isCurrent: () => boolean) => Promise<void> };
export function ExternalAgentTaskOptions(props: TaskOptionsProps) {
  const control = useExternalAgentTaskOptions(props);
  return <ExternalAgentTaskOptionsView {...props} control={control} />;
}
export function ExternalAgentTaskOptionsView(props: TaskOptionsProps & { control: ReturnType<typeof useExternalAgentTaskOptions> }) {
  const control = props.control;
  const key = JSON.stringify([props.workspaceKey, props.sessionId]);
  const owner = useRef(key); owner.current = key;
  const generation = useRef(0);
  const [creating, setCreating] = useState<string>();
  useEffect(() => {
    setCreating(undefined);
    return () => { generation.current++; };
  }, [key]);
  const [createError, setCreateError] = useState<{ key: string; message: string }>();
  return <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-ui-sm" aria-label="OpenCode task options">
    {props.sessionId ? <>
      <Button variant="outline" size="sm" disabled={props.disabled || control.busy} onClick={() => { void control.refresh(); }}>Refresh task options</Button>
      {control.options?.options.filter(o => o.id === "model" || o.id === "agent").map(o => <label key={o.id} className="flex items-center gap-2">{o.name}<Select disabled={props.disabled || control.busy} value={toSelectValue(o.values.some(v => v.id === o.currentValue) ? o.currentValue : "")} onValueChange={(raw) => { const nextValue = fromSelectValue(raw);  void control.select(o.id, nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label={`OpenCode ${o.name}`}>
<SelectValue />
</SelectTrigger>
<SelectContent>
        <SelectItem value={SELECT_EMPTY_VALUE} disabled>Choose {o.name.toLowerCase()}</SelectItem>
        {o.values.map(v => <SelectItem value={v.id} key={v.id}>{v.name}</SelectItem>)}
      </SelectContent>
</Select></label>)}
      <span className="text-foreground-subtle">Choose a model before sending. Plan uses the reported plan agent.</span>
    </> : <Button variant="outline" size="sm" disabled={creating === key || props.disabled} onClick={() => {
      const version = ++generation.current; setCreating(key); setCreateError(undefined);
      void props.createDraft?.(() => owner.current === key && version === generation.current).catch(e => {
        if (owner.current === key && version === generation.current) setCreateError({ key, message: e instanceof Error ? e.message : "Could not create the OpenCode task." });
      }).finally(() => { if (owner.current === key && version === generation.current) setCreating(undefined); });
    }}>Create OpenCode task to choose model and agent</Button>}
    {control.error || createError?.key === key ? <p role="alert" className="text-ui-sm text-destructive">{control.error ?? createError?.message}</p> : null}
  </div>;
}
