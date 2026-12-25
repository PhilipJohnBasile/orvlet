/**
 * Model library → 3D (specs/orvlet-engine-row567-3d-generation.md, "3D panel"): a primitive-scene GLB
 * laid out by a local chat model through the Orvlet Engine, saved in the engine's scenes3d folder,
 * shown in a built-in viewer, and the gallery of that folder with Show in Finder. Everything goes
 * through Main; the engine's token never reaches here.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BoxIcon, Loader2Icon } from "lucide-react";
import {
  ENGINE_SCENE3D_MAX_PROMPT_CHARS,
  projectScene3d,
  readGlbScene,
  type EngineScene3dEntry,
  type Scene3dDocument,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { PromptEnhanceControl } from "./PromptEnhanceControl.js";
import { SplatFileCard } from "./SplatViewer.js";

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function Scene3dViewer({ scene }: { scene: Scene3dDocument }) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [yaw, setYaw] = useState(0.7);
  const [pitch, setPitch] = useState(0.45);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const width = 480;
  const height = 320;
  const triangles = useMemo(() => projectScene3d(scene, { width, height, yaw, pitch }), [scene, yaw, pitch]);
  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, width, height);
    for (const triangle of triangles) {
      const [ax, ay, bx, by, cx, cy] = triangle.points;
      context.beginPath();
      context.moveTo(ax, ay);
      context.lineTo(bx, by);
      context.lineTo(cx, cy);
      context.closePath();
      context.fillStyle = triangle.fill;
      context.strokeStyle = triangle.fill;
      context.fill();
      context.stroke();
    }
  }, [triangles]);
  return (
    <div className="space-y-1">
      <canvas
        ref={canvas}
        width={width}
        height={height}
        className="max-w-full cursor-grab rounded-md border border-border bg-muted/40"
        data-testid="scenes3d-viewer"
        data-triangles={triangles.length}
        aria-label={`3D view of ${scene.title}`}
        onPointerDown={(event) => {
          drag.current = { x: event.clientX, y: event.clientY };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!drag.current) return;
          const dx = event.clientX - drag.current.x;
          const dy = event.clientY - drag.current.y;
          drag.current = { x: event.clientX, y: event.clientY };
          setYaw((value) => value + dx * 0.01);
          setPitch((value) => Math.max(-1.4, Math.min(1.4, value + dy * 0.01)));
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
      />
      <p className="text-ui-xs text-foreground-subtle" data-testid="scenes3d-viewer-summary">
        {scene.title}: {scene.meshes.length} objects, {scene.vertexCount} vertices, {scene.triangleCount} triangles. Drag to turn.
      </p>
    </div>
  );
}

export function Scenes3dTab() {
  const platform = usePlatform();
  const available = Boolean(platform.engineScenes3d);
  const [models, setModels] = useState<string[] | null>(null);
  const [model, setModel] = useState<string>("");
  const [prompt, setPrompt] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [scenes, setScenes] = useState<readonly EngineScene3dEntry[] | null>(null);
  const [shown, setShown] = useState<{ id: string; scene: Scene3dDocument } | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!platform.engineScenes3d) return;
    const result = await platform.engineScenes3d({ action: "list" });
    if (!mounted.current) return;
    if (result.ok && result.action === "list") setScenes(result.scenes);
    else {
      if (!result.ok) logger.warn("[Scenes3dPanel] Listing scenes failed", result.message);
      setScenes((previous) => previous ?? []);
    }
  }, [platform]);

  const open = useCallback(
    async (id: string) => {
      if (!platform.engineScenes3d) return;
      const result = await platform.engineScenes3d({ action: "read", id });
      if (!mounted.current) return;
      if (!result.ok) return setError(result.message);
      if (result.action !== "read") return;
      try {
        setShown({ id, scene: readGlbScene(decodeBase64(result.glbBase64)) });
        setError(null);
      } catch (readError) {
        setError(`The scene could not be shown: ${readError instanceof Error ? readError.message : String(readError)}`);
      }
    },
    [platform],
  );

  useEffect(() => {
    void refresh();
    if (!platform.engineScenes3d) return;
    void platform.engineScenes3d({ action: "models" }).then((result) => {
      if (!mounted.current) return;
      if (result.ok && result.action === "models") {
        setModels(result.models);
        setModel((current) => current || result.models[0] || "");
      } else {
        setModels([]);
        if (!result.ok) setError(result.message);
      }
    });
  }, [platform, refresh]);

  const generate = async () => {
    if (running || !platform.engineScenes3d || !model || !prompt.trim()) return;
    setRunning(true);
    setError(null);
    setNote(null);
    try {
      const result = await platform.engineScenes3d({ action: "generate", model, prompt: prompt.trim() });
      if (!mounted.current) return;
      if (!result.ok) return setError(result.message);
      if (result.action !== "generate") return;
      const seconds = result.scene.seconds !== undefined ? ` in ${result.scene.seconds.toFixed(1)} s` : "";
      setNote(`Generated ${result.scene.id} with ${result.scene.model ?? model}${seconds}.`);
      await refresh();
      await open(result.scene.id);
    } catch (generateError) {
      if (mounted.current) setError(generateError instanceof Error ? generateError.message : String(generateError));
    } finally {
      if (mounted.current) setRunning(false);
    }
  };

  if (!available) {
    return (
      <p className="text-ui-sm text-foreground-subtle" data-testid="scenes3d-unavailable">
        3D scene generation runs in the Orvlet desktop app on this Mac.
      </p>
    );
  }

  return (
    <div className="space-y-4" data-testid="scenes3d-panel">
      <SettingsGroupCard>
        <div className="space-y-3 p-4">
          <p className="text-ui-sm text-foreground-subtle">
            A local chat model lays out a small scene of boxes, spheres and cylinders; the Orvlet Engine builds the
            meshes and saves a .glb file. This is primitive layout, not a trained 3D generator.
          </p>
          {models && models.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="scenes3d-no-model">
              No local chat model is installed. Download one in Browse, then come back.
            </p>
          ) : (
            <Select value={model} onValueChange={setModel} disabled={running || !models}>
              <SelectTrigger aria-label="Chat model" className="w-96 max-w-full" data-testid="scenes3d-model">
                <SelectValue placeholder="Loading models…" />
              </SelectTrigger>
              <SelectContent>
                {(models ?? []).map((id) => (
                  <SelectItem key={id} value={id}>
                    {id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Textarea
            value={prompt}
            onChange={(event) => setPrompt(event.target.value.slice(0, ENGINE_SCENE3D_MAX_PROMPT_CHARS))}
            placeholder="Describe a scene, for example: a red table with four legs and a blue ball on top"
            aria-label="3D scene prompt"
            data-testid="scenes3d-prompt"
            disabled={running}
            rows={3}
          />
          <PromptEnhanceControl kind="3d" prompt={prompt} onUse={(text) => setPrompt(text.slice(0, ENGINE_SCENE3D_MAX_PROMPT_CHARS))} disabled={running} testId="scenes3d-enhance" />
          <div className="flex items-center gap-3">
            <Button
              type="button"
              size="sm"
              onClick={() => void generate()}
              disabled={running || !model || !prompt.trim()}
              data-testid="scenes3d-generate"
            >
              {running ? <Loader2Icon className="size-4 animate-spin" /> : <BoxIcon className="size-4" />}
              {running ? "Generating…" : "Generate scene"}
            </Button>
            {note ? (
              <p className="text-ui-sm text-foreground-subtle" data-testid="scenes3d-note">
                {note}
              </p>
            ) : null}
          </div>
          {error ? (
            <p className="text-ui-sm text-destructive" role="alert" data-testid="scenes3d-error">
              {error}
            </p>
          ) : null}
          {shown ? (
            <div data-testid="scenes3d-shown" data-scene-id={shown.id}>
              <Scene3dViewer scene={shown.scene} />
            </div>
          ) : null}
        </div>
      </SettingsGroupCard>
      <SettingsGroupCard>
        <div className="space-y-2 p-4" data-testid="scenes3d-gallery">
          <h3 className="text-ui-sm font-medium text-foreground">Saved scenes</h3>
          {scenes && scenes.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">No scenes yet.</p>
          ) : null}
          {(scenes ?? []).map((scene) => (
            <div key={scene.id} className="flex flex-wrap items-center gap-2" data-testid="scenes3d-gallery-item" data-scene-id={scene.id}>
              <span className="text-ui-sm font-mono">{scene.id}</span>
              <span className="text-ui-xs text-foreground-subtle">{Math.max(1, Math.round(scene.bytes / 1024))} KB</span>
              {scene.prompt ? <span className="text-ui-xs text-foreground-subtle">“{scene.prompt.slice(0, 80)}”</span> : null}
              <Button type="button" size="sm" variant="outline" onClick={() => void open(scene.id)} data-testid="scenes3d-gallery-open">
                Show
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => void platform.engineScenes3d?.({ action: "reveal", id: scene.id })}
              >
                Show in Finder
              </Button>
            </div>
          ))}
        </div>
      </SettingsGroupCard>
      <SplatFileCard />
    </div>
  );
}
