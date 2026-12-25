/**
 * Settings → Media → Create (specs/media-creation-jobs.md, "Settings → Media"): the active project's
 * media jobs on an explicitly chosen route. The Local Host owns routes and jobs; this tab keeps only
 * the last lists it read and re-reads them while a job of this project is still running.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IMediaCreationService, MediaJobRecord, MediaModality, MediaRouteView } from "@orvlet/services";
import type { MediaWorkspaceRef } from "@orvlet/shared";
import { findOpenImageToolRouteSpec, validateOpenImageToolSize } from "@orvlet/shared/media-tool-routes";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { parseModelOptions } from "@/settings/media/parseModelOptions.js";
import { MediaJobProgressView } from "@/settings/media/MediaJobProgress.js";
import { PromptEnhanceControl } from "@/settings/model-library/PromptEnhanceControl.js";

const RETRYABLE = new Set(["failed", "interrupted", "canceled"]);
const TERMINAL = new Set(["succeeded", "failed", "canceled", "interrupted", "submission-unknown"]);
const POLL_MS = 1_500;
const MODALITY_LABEL: Record<MediaModality, string> = { image: "Image", audio: "Speech audio", music: "Music", video: "Video clip", document: "Document to Markdown", model3d: "3D model (Gaussian splat)" };

/** Where a route runs, in plain words (specs/media-tool-routes.md, "Settings → Media"). */
export function routePlace(route: MediaRouteView): string {
  if (route.kind === "hybrid") {
    const stages = route.stages ?? [];
    return `stage 1 on this Mac (${stages[0]?.provider ?? "local"}), stage 2 on ${route.runnerIdentity ?? stages[1]?.provider ?? "the runner"}`;
  }
  if (route.kind === "external") return route.runnerIdentity ? `on your runner ${route.runnerIdentity}` : "external service";
  return "on this Mac";
}

/** Human-readable route description including open image generator engine, lane and license metadata (row 2990). */
export function describeMediaRoute(route: MediaRouteView): string {
  const openImage = findOpenImageToolRouteSpec(route.routeId) ?? findOpenImageToolRouteSpec(route.model);
  const license = route.license ?? openImage?.license;
  const parts = [
    route.provider,
    route.model,
    routePlace(route),
    ...(openImage ? [`${openImage.engine} (${openImage.lane} lane, default ${openImage.defaultSize}, ${openImage.defaultSteps} steps, multiples of ${openImage.sizeMultiple})`] : []),
    ...(license ? [`License: ${license}`] : []),
  ];
  return parts.join(" · ");
}

/** What leaves this Mac, for the consent row. */
export function uploadDescription(route: MediaRouteView, withReference: boolean): string {
  const target = route.runnerIdentity ?? route.provider;
  const sent = route.kind === "hybrid"
    ? `the prompt and what stage 1 makes on this Mac${withReference ? " (your reference file stays here)" : ""}`
    : `the prompt${withReference ? " and the reference file" : ""}`;
  const cost = route.runnerIdentity && !route.estimatedCostPerRequest
    ? "It runs on a machine you own; Orvlet bills nothing."
    : `Estimated cost ${route.estimatedCostPerRequest ?? 0} ${route.costUnit ?? "units"} per request.`;
  return `${target} receives ${sent}${route.runnerIdentity ? " over SSH" : ""}. ${cost}`;
}

export function mediaErrorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

function parseOptionalNumber(text: string): number | undefined | null {
  if (!text.trim()) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function clampImageCount(raw: string | number, maxCount?: number): number {
  const upper = Math.max(1, maxCount ?? 8);
  const parsed = Math.trunc(Number(raw) || 1);
  return Math.min(upper, Math.max(1, parsed));
}

function clampImageCountInput(value: string, maxCount?: number): string {
  if (!value.trim()) return "";
  if (!/^\d+$/u.test(value.trim())) return value;
  return String(clampImageCount(value, maxCount));
}

export function MediaCreateTab({ service, workspace }: { service: IMediaCreationService; workspace: MediaWorkspaceRef }) {
  const [routes, setRoutes] = useState<MediaRouteView[] | null>(null);
  const [jobs, setJobs] = useState<MediaJobRecord[]>([]);
  const [routeId, setRouteId] = useState("");
  const [modality, setModality] = useState<MediaModality | "">("");
  const [prompt, setPrompt] = useState("");
  const [count, setCount] = useState("1");
  const [duration, setDuration] = useState("");
  const [crossfade, setCrossfade] = useState("");
  const [seed, setSeed] = useState("");
  const [size, setSize] = useState("");
  const [steps, setSteps] = useState("");
  const [modelOptions, setModelOptions] = useState("");
  const [reference, setReference] = useState("");
  const [controlType, setControlType] = useState("none");
  const [consentUpload, setConsentUpload] = useState(false);
  const [consentCost, setConsentCost] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);

  const reload = useCallback(async () => {
    const current = ++epoch.current;
    try {
      const [nextRoutes, nextJobs] = await Promise.all([service.listRoutes({ workspace }), service.list({ workspace })]);
      if (current !== epoch.current) return;
      setRoutes(nextRoutes);
      setJobs(nextJobs);
    } catch (loadError) {
      if (current !== epoch.current) return;
      setError(mediaErrorText(loadError));
      setRoutes((previous) => previous ?? []);
    }
  }, [service, workspace]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const active = jobs.some((job) => !TERMINAL.has(job.state));
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      service.list({ workspace }).then(setJobs, (pollError: unknown) => logger.warn("[media] job list failed", pollError));
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [active, service, workspace]);

  const route = routes?.find((entry) => entry.routeId === routeId);
  const openImageSpec = useMemo(() => (route ? (findOpenImageToolRouteSpec(route.routeId) ?? findOpenImageToolRouteSpec(route.model)) : undefined), [route]);
  const modalities = useMemo(() => (route ? (Object.keys(route.modalities) as MediaModality[]) : []), [route]);
  const effectiveModality: MediaModality | "" = modality && modalities.includes(modality) ? modality : (modalities[0] ?? "");
  const capability = route && effectiveModality ? route.modalities[effectiveModality] : undefined;
  // A runner route and a hybrid route both send data off this Mac, so both need the explicit consent.
  const external = route?.kind === "external" || route?.kind === "hybrid";
  const hybrid = route?.kind === "hybrid";
  const needsConsent = external && !(consentUpload && consentCost);

  const submit = async () => {
    if (!route || !effectiveModality) return;
    const settings: Record<string, string | number> = {};
    const seedValue = parseOptionalNumber(seed);
    const stepsValue = parseOptionalNumber(steps);
    const durationValue = parseOptionalNumber(duration);
    if (seedValue === null || stepsValue === null || durationValue === null) {
      setError("Seed, steps and duration must be numbers.");
      return;
    }
    if (seedValue !== undefined) settings.seed = Math.trunc(seedValue);
    if (stepsValue !== undefined) settings.steps = Math.trunc(stepsValue);
    if (size.trim()) {
      const match = /^(\d{2,4})x(\d{2,4})$/u.exec(size.trim());
      if (!match) {
        setError("Size looks like 512x512.");
        return;
      }
      if (effectiveModality === "image") {
        const sizeProblem = validateOpenImageToolSize(route.routeId, size) ?? validateOpenImageToolSize(route.model, size);
        if (sizeProblem) {
          setError(sizeProblem);
          return;
        }
      }
      if (effectiveModality === "video") {
        settings.width = Number(match[1]);
        settings.height = Number(match[2]);
      } else settings.size = size.trim();
    }
    if (controlType !== "none") settings.controlType = controlType;
    const parsedOptions = parseModelOptions(modelOptions);
    if (typeof parsedOptions === "string") return setError(parsedOptions);
    Object.assign(settings, parsedOptions);
    if (effectiveModality === "video" && crossfade.trim()) {
      const frames = Number(crossfade);
      if (!Number.isInteger(frames) || frames < 0) {
        setError("Crossfade frames must be a whole number (0 for a hard cut).");
        return;
      }
      settings.blendFrames = frames;
    }
    setBusy(true);
    setError(null);
    try {
      const clampedCount = clampImageCount(count, capability?.maxCount);
      const result = await service.submit({
        workspace,
        routeId: route.routeId,
        modality: effectiveModality,
        prompt,
        ...(effectiveModality === "image" ? { count: clampedCount } : {}),
        ...(durationValue !== undefined && capability?.maxDurationSeconds !== undefined ? { durationSeconds: durationValue } : {}),
        ...(Object.keys(settings).length ? { settings } : {}),
        ...(reference.trim() ? { inputAssetPaths: [reference.trim()] } : {}),
        ...(external
          ? {
              consent: {
                routeId: route.routeId,
                uploadScope: hybrid
                  ? (["prompt", "generatedAssets"] as const).slice()
                  : reference.trim() ? (["prompt", "inputAssets"] as const).slice() : ["prompt" as const],
                maxCost: (route.estimatedCostPerRequest ?? 0) * (effectiveModality === "image" ? clampedCount : 1),
              },
            }
          : {}),
      });
      if (!result.ok) setError(result.message);
      await reload();
    } catch (submitError) {
      setError(mediaErrorText(submitError));
    } finally {
      setBusy(false);
    }
  };

  const act = async (operation: () => Promise<unknown>) => {
    try {
      await operation();
      await reload();
    } catch (actionError) {
      setError(mediaErrorText(actionError));
    }
  };

  return (
    <div className="space-y-4" data-testid="media-create">
      <SettingsGroupCard>
        <SettingsRow
          label="Route"
          description={route ? describeMediaRoute(route) : "Choose where the media is made. Nothing is chosen for you."}
          controlLayout="wide"
          control={
            <Select
              value={routeId}
              onValueChange={(value) => {
                setRouteId(value);
                setModality("");
                setConsentUpload(false);
                setConsentCost(false);
                const nextRoute = routes?.find((entry) => entry.routeId === value);
                const firstModality = nextRoute ? (Object.keys(nextRoute.modalities) as MediaModality[])[0] : undefined;
                const nextMax = firstModality ? nextRoute?.modalities[firstModality]?.maxCount : undefined;
                setCount((prev) => clampImageCountInput(prev, nextMax));
              }}
            >
              <SelectTrigger aria-label="Media route" data-testid="media-route-select" className="min-w-70">
                <SelectValue placeholder={routes === null ? "Loading routes…" : routes.length === 0 ? "No routes on this host" : "Choose a route"} />
              </SelectTrigger>
              <SelectContent>
                {(routes ?? []).map((entry) => (
                  <SelectItem key={entry.routeId} value={entry.routeId} disabled={!entry.available}>
                    {entry.provider}
                    {entry.available ? "" : ` (unavailable: ${entry.reason ?? "unavailable"})`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        {route ? (
          <SettingsRow
            label="Kind of media"
            description={capability ? `Up to ${capability.maxCount} per job${capability.maxDurationSeconds !== undefined ? `, at most ${capability.maxDurationSeconds} s` : ""}${capability.acceptsInputAssets ? ", accepts a reference file" : ""}.` : undefined}
            control={
              <Select
                value={effectiveModality}
                onValueChange={(value) => {
                  const nextMod = value as MediaModality;
                  setModality(nextMod);
                  setCount((prev) => clampImageCountInput(prev, route.modalities[nextMod]?.maxCount));
                }}
              >
                <SelectTrigger aria-label="Kind of media" data-testid="media-modality-select"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {modalities.map((entry) => <SelectItem key={entry} value={entry}>{MODALITY_LABEL[entry]}</SelectItem>)}
                </SelectContent>
              </Select>
            }
          />
        ) : null}
        {route ? (
          <SettingsRow
            label={effectiveModality === "audio" ? "Text to speak" : "Prompt"}
            controlLayout="stacked"
            control={<Textarea aria-label="Media prompt" data-testid="media-prompt" value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={3} className="w-full" />}
          />
        ) : null}
        {route && (effectiveModality === "image" || effectiveModality === "video") ? (
          <SettingsRow
            label="Enhance prompt"
            description="Rewrites this idea into a detailed prompt with a local chat model; nothing is created and the field changes only when you use it."
            controlLayout="stacked"
            control={<PromptEnhanceControl kind={effectiveModality === "video" ? "video" : "image"} prompt={prompt} onUse={setPrompt} disabled={busy} testId="media-enhance" />}
          />
        ) : null}
        {route ? (
          <SettingsRow
            label="Options"
            description={openImageSpec ? `Leave a field empty for ${openImageSpec.label}'s default (${openImageSpec.defaultSize}, ${openImageSpec.defaultSteps} steps, multiples of ${openImageSpec.sizeMultiple}).` : "Leave a field empty for the route's default."}
            controlLayout="stacked"
            control={
              <div className="flex flex-wrap gap-2">
                {effectiveModality === "image" ? (
                  <Input
                    type="number"
                    min={1}
                    max={capability?.maxCount}
                    aria-label="Count"
                    data-testid="media-count"
                    value={count}
                    onChange={(event) => setCount(clampImageCountInput(event.target.value, capability?.maxCount))}
                    className="w-20"
                    placeholder="Count"
                  />
                ) : null}
                {capability?.maxDurationSeconds !== undefined && effectiveModality !== "audio" ? <Input aria-label="Duration in seconds" data-testid="media-duration" value={duration} onChange={(event) => setDuration(event.target.value)} className="w-32" placeholder="Seconds" /> : null}
                {effectiveModality === "video" ? <Input aria-label="Crossfade frames between windows" title="A clip longer than the model's window is made in overlapping windows; this many frames are crossfaded at each seam (0 for a hard cut)." data-testid="media-crossfade" value={crossfade} onChange={(event) => setCrossfade(event.target.value)} className="w-40" placeholder="Crossfade frames" /> : null}
                {effectiveModality === "image" || effectiveModality === "video" ? <Input aria-label="Size" data-testid="media-size" value={size} onChange={(event) => setSize(event.target.value)} className="w-32" placeholder={openImageSpec?.defaultSize ?? "512x512"} /> : null}
                {effectiveModality === "image" || effectiveModality === "video" || effectiveModality === "music" || effectiveModality === "model3d" ? <Input aria-label="Seed" data-testid="media-seed" value={seed} onChange={(event) => setSeed(event.target.value)} className="w-32" placeholder="Seed" /> : null}
                {effectiveModality === "image" || effectiveModality === "music" || effectiveModality === "video" || effectiveModality === "model3d" ? <Input aria-label="Steps" data-testid="media-steps" value={steps} onChange={(event) => setSteps(event.target.value)} className="w-24" placeholder={openImageSpec ? `Steps (${openImageSpec.defaultSteps})` : "Steps"} /> : null}
                <Input aria-label="Model options" data-testid="media-model-options" value={modelOptions} onChange={(event) => setModelOptions(event.target.value)} className="min-w-60" placeholder="Model options: colorDepth=16, quantizeBits=4" />
              </div>
            }
          />
        ) : null}
        {capability?.acceptsInputAssets ? (
          <SettingsRow
            label={effectiveModality === "video" ? "First frame" : effectiveModality === "document" ? "Page image or audio clip" : effectiveModality === "model3d" ? "Object image" : "Control image"}
            description={effectiveModality === "video" ? "A PNG or JPEG in this project, relative to its folder. The clip starts from it." : effectiveModality === "document" ? "A PNG or JPEG of a page, or a 16 kHz mono WAV clip, in this project, relative to its folder. The result is a Markdown file." : effectiveModality === "model3d" ? "A PNG, JPEG or WebP of one object in this project, relative to its folder. The result is a 3D Gaussian splat (.ply) the preview opens." : "A PNG in this project and the ControlNet condition it carries. The engine checks that a ControlNet for it exists."}
            controlLayout="stacked"
            control={
              <div className="flex flex-wrap gap-2">
                <Input aria-label="Reference file" data-testid="media-reference" value={reference} onChange={(event) => setReference(event.target.value)} className="min-w-70" placeholder="art/reference.png" />
                {effectiveModality === "image" ? (
                  <Select value={controlType} onValueChange={setControlType}>
                    <SelectTrigger aria-label="Control condition" data-testid="media-control-type"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">No control</SelectItem>
                      <SelectItem value="canny">Edges (canny)</SelectItem>
                      <SelectItem value="lineart">Line art</SelectItem>
                      <SelectItem value="depth">Depth map</SelectItem>
                      <SelectItem value="pose">Pose skeleton</SelectItem>
                    </SelectContent>
                  </Select>
                ) : null}
              </div>
            }
          />
        ) : null}
        {external && route ? (
          <SettingsRow
            label={route.runnerIdentity ? "Your runner" : "External service"}
            description={uploadDescription(route, reference.trim() !== "")}
            controlLayout="stacked"
            control={
              <div className="space-y-2 text-ui-base">
                <label className="flex items-center gap-2">
                  <Checkbox checked={consentUpload} onCheckedChange={(value) => setConsentUpload(value === true)} aria-label="Confirm upload" />
                  Send this to {route.runnerIdentity ?? route.provider}
                </label>
                <label className="flex items-center gap-2">
                  <Checkbox checked={consentCost} onCheckedChange={(value) => setConsentCost(value === true)} aria-label="Confirm cost" />
                  {route.runnerIdentity && !route.estimatedCostPerRequest ? "Run it on that machine (Orvlet bills nothing)" : "Accept the estimated cost"}
                </label>
              </div>
            }
          />
        ) : null}
        <div className="flex items-center gap-3 border-t border-border px-4 py-3">
          <Button data-testid="media-submit" disabled={!route || !route.available || !prompt.trim() || busy || needsConsent} onClick={() => void submit()}>Create</Button>
          {error ? <span role="alert" className="text-ui-base text-destructive" data-testid="media-error">{error}</span> : null}
        </div>
      </SettingsGroupCard>

      <SettingsGroupCard>
        <div className="px-4 py-3 text-ui-base font-medium text-foreground">Jobs in this project</div>
        {jobs.length === 0 ? (
          <div className="border-t border-border px-4 py-3 text-ui-base text-foreground-subtle" data-testid="media-jobs-empty">No media jobs yet.</div>
        ) : (
          jobs.map((job) => (
            <div key={job.jobId} className="border-t border-border px-4 py-3" data-testid="media-job" data-job-id={job.jobId} data-job-state={job.state}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-ui-base font-medium text-foreground">{MODALITY_LABEL[job.modality]}</span>
                <span className="text-ui-sm text-foreground-subtle" data-testid="media-job-state">{job.state}</span>
                <span className="text-ui-sm text-foreground-subtle">{job.provider} · {job.model}</span>
                <span className="ml-auto flex gap-2">
                  {!TERMINAL.has(job.state) ? (
                    <Button size="sm" variant="outline" data-testid="media-job-cancel" onClick={() => void act(() => service.cancel({ workspace, jobId: job.jobId }))}>Cancel</Button>
                  ) : null}
                  {job.routeKind === "local" && job.progress?.windows && RETRYABLE.has(job.state) ? (
                    <Button
                      size="sm" variant="outline" data-testid="media-job-retry"
                      title="Makes only the windows that are missing; finished windows are kept."
                      onClick={() => void act(async () => { const result = await service.retry({ workspace, jobId: job.jobId }); if (!result.ok) setError(result.message); })}
                    >Retry</Button>
                  ) : null}
                  {job.routeKind !== "local" && !TERMINAL.has(job.state) ? (
                    <Button size="sm" variant="outline" onClick={() => void act(() => service.refresh({ workspace, jobId: job.jobId }))}>Refresh</Button>
                  ) : null}
                </span>
              </div>
              <div className="mt-1 text-ui-sm text-foreground-subtle">{job.prompt}</div>
              {job.routeKind === "hybrid" && job.stage ? (
                <div className="mt-1 text-ui-sm text-foreground-subtle" data-testid="media-job-stage">Stage {job.stage} of 2 · {job.stage === 1 ? "on this Mac" : "on the runner"}</div>
              ) : null}
              {job.providerJobId && job.routeKind !== "local" ? (
                <div className="mt-1 font-mono text-ui-xs text-foreground-subtle" data-testid="media-job-provider-id">{job.providerJobId}</div>
              ) : null}
              {job.message ? <div className="mt-1 text-ui-sm text-foreground" data-testid="media-job-message">{job.message}</div> : null}
              <MediaJobProgressView job={job} />
              {job.artifacts.map((artifact) => (
                <div key={artifact.path} className="mt-1 font-mono text-ui-xs text-foreground" data-testid="media-job-artifact">
                  {artifact.path} · {artifact.mime} · {artifact.bytes} bytes · sha256 {artifact.sha256.slice(0, 12)}
                </div>
              ))}
              <div className="mt-1 text-ui-xs text-foreground-subtlest">{job.history.map((entry) => entry.state).join(" → ")}</div>
            </div>
          ))
        )}
      </SettingsGroupCard>
    </div>
  );
}
