/**
 * Train → Model Studio → Routes (specs/model-studio-route-row2825.md, row 2825): several small experts and a router
 * trained on their own prompts, evaluated against one general model on your own held-out set, tried on a prompt,
 * and exported as one named route.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { RouteEvaluation, RouteRecord, TrainingAdapterView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

export function TrainStudioRoute({ adapters, call, disabled }: { adapters: readonly TrainingAdapterView[]; call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const [domains, setDomains] = useState<Record<string, string>>({});
  const [general, setGeneral] = useState("");
  const [setPath, setSetPath] = useState("");
  const [version, setVersion] = useState("held-out-v1");
  const [name, setName] = useState("");
  const [result, setResult] = useState<RouteEvaluation | undefined>();
  const [routes, setRoutes] = useState<readonly RouteRecord[]>([]);
  const [prompt, setPrompt] = useState("");
  const [routed, setRouted] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const chosen = Object.keys(domains);
  const refresh = useCallback(async () => { const r = await call({ op: "listRoutes" }); if (r.routes) setRoutes(r.routes); }, [call]);
  useEffect(() => { void refresh().catch(() => undefined); }, [refresh]);
  const work = async (label: string, fn: () => Promise<void>) => {
    setBusy(label); setError(null);
    try { await fn(); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); } finally { setBusy(null); }
  };
  const ready = chosen.length >= 2 && chosen.every((id) => domains[id]!.trim()) && new Set(chosen.map((id) => domains[id]!.trim())).size === chosen.length && Boolean(setPath) && /^[a-z0-9][a-z0-9-]{0,40}$/u.test(name);
  const evaluate = () => work("evaluate", async () => {
    setResult(undefined);
    const response = await call({ op: "evaluateRoute", name, experts: chosen.map((id) => ({ domain: domains[id]!.trim(), adapterId: id })), ...(general ? { generalAdapterId: general } : {}), evaluationSetPath: setPath, evaluationSetVersion: version.trim() || "held-out" });
    if (!response.ok || !response.routeEvaluation) throw new Error(response.error ?? "The route was not evaluated.");
    setResult(response.routeEvaluation);
    if (response.routes) setRoutes(response.routes);
  });
  const tryPrompt = () => work("route", async () => {
    const response = await call({ op: "routePrompt", name: routes[0]!.id, prompt });
    if (!response.ok || !response.routedPrompt) throw new Error(response.error ?? "No route.");
    setRouted(`${response.routedPrompt.domain} → ${response.routedPrompt.adapterId}`);
  });
  const exportRoute = () => work("export", async () => {
    const path = await platform.selectDirectory();
    if (!path || !routes[0]) return;
    const response = await call({ op: "exportRoute", name: routes[0].id, destination: { kind: "folder", path } });
    if (!response.ok || !response.studioBundle) throw new Error(response.error ?? "The route was not exported.");
    setNote(`Exported route ${response.studioBundle.name} (${response.studioBundle.files} files), signed. Saved at ${response.studioBundle.path}.`);
  });
  if (adapters.length < 2) return null;
  return (
    <div className="space-y-2" data-testid="train-route">
      <div className="text-ui-sm font-medium text-foreground">Expert route</div>
      <div className="space-y-1">
        {adapters.map((view) => (
          <div key={view.record.id} className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
            <Checkbox checked={view.record.id in domains} aria-label={`Route to ${view.record.name}`} onCheckedChange={(on) => setDomains((current) => { const next = { ...current }; if (on === true) next[view.record.id] = view.record.name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").slice(0, 30); else delete next[view.record.id]; return next; })} />
            {view.record.name}
            {view.record.id in domains ? <Input value={domains[view.record.id]} aria-label={`Domain of ${view.record.name}`} className="h-7 w-36" onChange={(event) => setDomains((current) => ({ ...current, [view.record.id]: event.target.value }))} /> : null}
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Compare with
          <Select value={toSelectValue(general)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setGeneral(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="General model">
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value={SELECT_EMPTY_VALUE}>The base model</SelectItem>
            {adapters.filter((view) => !(view.record.id in domains)).map((view) => <SelectItem value={view.record.id} key={view.record.id}>{view.record.name}</SelectItem>)}
          </SelectContent>
</Select>
        </label>
        <Button type="button" size="sm" variant="outline" data-testid="train-route-choose-set" onClick={() => void platform.selectFile().then((path) => path && setSetPath(path))}>{setPath ? setPath.split("/").at(-1) : "Choose your tasks…"}</Button>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Set label<Input value={version} aria-label="Route set label" className="w-32" onChange={(event) => setVersion(event.target.value)} /></label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Route name<Input value={name} aria-label="Route name" className="w-36" onChange={(event) => setName(event.target.value)} /></label>
        <Button type="button" size="sm" variant="outline" disabled={disabled || !ready || busy !== null} data-testid="train-route-evaluate" onClick={() => void evaluate()}>
          {busy === "evaluate" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Train router and evaluate
        </Button>
      </div>
      {result ? (
        <div className="space-y-0.5 text-ui-xs text-foreground-subtle" data-testid="train-route-result" data-verdict={result.verdict}>
          <p className="text-ui-sm text-foreground">Routing {result.verdict === "routing-better" ? "beats" : result.verdict === "general-better" ? "loses to" : "ties"} the {result.generalLabel}: held-out loss {result.routedLoss.toFixed(4)} routed vs {result.generalLoss.toFixed(4)} ({result.rows} rows).</p>
          <p>Router accuracy on {result.routerHeldOutExamples} held-out training prompts: {Math.round(result.routerHeldOutAccuracy * 100)}%. Routed rows: {Object.entries(result.routedTo).map(([d, n]) => `${d} ${n}`).join(", ")}.</p>
          <p>Each expert alone on all rows: {Object.entries(result.expertLoss).map(([d, l]) => `${d} ${l.toFixed(4)}`).join(", ")}.</p>
        </div>
      ) : null}
      {routes[0] ? (
        <div className="flex flex-wrap items-end gap-2" data-testid="train-route-saved">
          <span className="text-ui-xs text-foreground-subtle">Route {routes[0].id}</span>
          <Input value={prompt} aria-label="Prompt to route" placeholder="Try a prompt" className="w-64" onChange={(event) => setPrompt(event.target.value)} />
          <Button type="button" size="sm" variant="ghost" disabled={!prompt.trim() || busy !== null} data-testid="train-route-try" onClick={() => void tryPrompt()}>Route it</Button>
          {routed ? <span className="text-ui-xs text-foreground" data-testid="train-route-routed">{routed}</span> : null}
          <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-route-export" onClick={() => void exportRoute()}>Export route…</Button>
        </div>
      ) : null}
      {note ? <p className="text-ui-xs text-foreground" data-testid="train-route-note">{note}</p> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
