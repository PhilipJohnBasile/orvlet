import { useState } from "react";
import {
  parseEditableScene,
  sceneJson,
  sceneSvg,
  type SceneElement,
} from "@orvlet/shared/editable-scene";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

/** Controls project directly into the existing file-editor text draft. */
export function EditableScenePanel(props: {
  text: string;
  fileName: string;
  onChange: (text: string) => void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  let scene;
  let preview;
  try {
    scene = parseEditableScene(props.text);
    preview = sceneSvg(scene);
  } catch {
    return (
      <p className="p-2 text-ui-sm text-muted-foreground">
        This file is not a supported editable scene. Raw source remains available.
      </p>
    );
  }
  const selected =
    scene.elements.find((element) => element.id === selectedId) ?? scene.elements[0]!;
  const update = (patch: Partial<SceneElement>) => {
    try {
      const next = {
        ...scene,
        elements: scene.elements.map((element) =>
          element.id === selected.id
            ? { ...element, ...patch, version: element.version + 1 }
            : element,
        ),
      };
      props.onChange(props.fileName.endsWith(".excalidraw") ? sceneJson(next) : sceneSvg(next));
      setError(null);
    } catch {
      setError("That object value is unsupported. The scene was preserved.");
    }
  };
  return (
    <section
      className="flex flex-wrap items-center gap-2 border-b border-border p-2 text-ui-sm"
      aria-label="Editable scene objects"
    >
      <label>
        Object{" "}
        <Select value={selected.id} onValueChange={(nextValue) => setSelectedId(nextValue)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Scene object">
<SelectValue />
</SelectTrigger>
<SelectContent>
          {scene.elements.map((element) => (
            <SelectItem value={element.id} key={element.id}>
              {element.id} · {element.type}
            </SelectItem>
          ))}
        </SelectContent>
</Select>
      </label>
      {(["x", "y", "width", "height"] as const).map((key) => (
        <label key={key}>
          {key}{" "}
          <input
            aria-label={`Object ${key}`}
            className="w-20 rounded border border-border bg-background px-1"
            type="number"
            value={selected[key]}
            onChange={(event) => update({ [key]: Number(event.target.value) })}
          />
        </label>
      ))}
      <label>
        Stroke{" "}
        <input
          aria-label="Object stroke"
          className="w-24 rounded border border-border bg-background px-1"
          value={selected.strokeColor}
          onChange={(event) => update({ strokeColor: event.target.value })}
        />
      </label>
      <label>
        Fill{" "}
        <input
          aria-label="Object fill"
          className="w-24 rounded border border-border bg-background px-1"
          value={selected.backgroundColor}
          onChange={(event) => update({ backgroundColor: event.target.value })}
        />
      </label>
      {selected.type === "text" ? (
        <label>
          Text{" "}
          <input
            aria-label="Object text"
            className="rounded border border-border bg-background px-1"
            value={selected.text}
            onChange={(event) =>
              update({ text: event.target.value, originalText: event.target.value })
            }
          />
        </label>
      ) : null}
      <Button size="xs" variant="ghost" onClick={() => setSelectedId(scene.elements[0]!.id)}>
        First object
      </Button>
      <span className="text-ui-xs text-muted-foreground">
        {scene.elements.length} objects ·{" "}
        {selected.groupIds.length ? `Groups: ${selected.groupIds.join(", ")}` : "No groups"} · Save
        uses the file editor.
      </span>
      {error ? <p role="alert">{error}</p> : null}
      {props.fileName.endsWith(".excalidraw") ? (
        <img
          className="max-h-64 w-full object-contain"
          alt="Editable scene preview"
          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(preview)}`}
        />
      ) : null}
    </section>
  );
}
