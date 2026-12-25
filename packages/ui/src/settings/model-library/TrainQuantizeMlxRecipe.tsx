// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { useMemo, useState } from "react";
import type { OrvletEngineModel, TrainingRequest, TrainingStateView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { mlxQuantizableModels, useAction } from "./trainShared.js";
import type { TrainCall } from "./trainCall.js";

const HUB_SOURCE = "__hub__";

/**
 * Recipe requantization (specs/orvlet-engine-recipe-requantization-row-1712.md): a per-path recipe
 * applied to a Library model or to a Hugging Face repository at one commit, fetched and converted
 * shard by shard above a free-disk floor.
 */
export function QuantizeMlxRecipe({ models, state, call }: { models: readonly OrvletEngineModel[]; state: TrainingStateView; call: TrainCall }) {
  const candidates = useMemo(() => mlxQuantizableModels(models), [models]);
  const [source, setSource] = useState("");
  const [repository, setRepository] = useState("");
  const [revision, setRevision] = useState("");
  const [recipePath, setRecipePath] = useState("");
  const [imatrixPath, setImatrixPath] = useState("");
  const [floor, setFloor] = useState("20");
  const [name, setName] = useState("");
  const { busy, error, run } = useAction();
  if (!state.engineAvailable) return null;
  const hub = source === HUB_SOURCE;
  const floorValue = Number(floor);
  const ready = Boolean(source) && Boolean(name.trim()) && recipePath.startsWith("/") && Number.isFinite(floorValue) && floorValue >= 0
    && (!hub || (repository.includes("/") && /^[0-9a-f]{40}$/u.test(revision.trim())));
  const request = (): TrainingRequest => ({
    op: "quantizeMlxRecipe",
    name: name.trim(),
    recipePath: recipePath.trim(),
    ...(hub ? { repository: repository.trim(), revision: revision.trim() } : { model: source }),
    ...(imatrixPath.trim() ? { imatrixPath: imatrixPath.trim() } : {}),
    freeDiskFloorGb: floorValue,
  });
  return (
    <div className="space-y-2 border-t border-border px-4 py-3" data-testid="train-quantize-mlx-recipe">
      <div className="text-ui-sm text-foreground">Quantize with a per-path recipe (no Python)</div>
      <div className="flex flex-wrap items-end gap-2">
        <Select value={source} onValueChange={setSource}>
          <SelectTrigger aria-label="Recipe source" className="w-72">
            <SelectValue placeholder="Choose a source" />
          </SelectTrigger>
          <SelectContent>
            {candidates.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.id}
              </SelectItem>
            ))}
            <SelectItem value={HUB_SOURCE}>Hugging Face repository at a commit</SelectItem>
          </SelectContent>
        </Select>
        {hub ? (
          <>
            <Input value={repository} aria-label="Repository" placeholder="owner/name" className="w-48" onChange={(event) => setRepository(event.target.value)} />
            <Input value={revision} aria-label="Commit" placeholder="40-character commit" className="w-72" onChange={(event) => setRevision(event.target.value)} />
          </>
        ) : null}
        <Input value={recipePath} aria-label="Recipe file" placeholder="/path/to/recipe.json" className="w-64" onChange={(event) => setRecipePath(event.target.value)} />
        <Input value={imatrixPath} aria-label="Importance matrix file" placeholder="Optional imatrix .safetensors" className="w-64" onChange={(event) => setImatrixPath(event.target.value)} />
        <Input value={floor} aria-label="Free-disk floor in GB" className="w-20" inputMode="decimal" onChange={(event) => setFloor(event.target.value)} />
        <Input value={name} aria-label="Recipe model name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
        <Button type="button" size="sm" variant="outline" disabled={busy !== null || !ready} data-testid="train-quantize-mlx-recipe-run"
          onClick={() => void run("quantize-mlx-recipe", async () => void (await call(request())))}>
          Quantize with recipe
        </Button>
      </div>
      <p className="text-ui-xs text-foreground-subtle">
        The recipe maps tensor-path patterns to bits and group size. A Hugging Face source is fetched, converted and deleted one shard
        at a time and stops before free space falls below the floor. The engine refuses any output whose recorded quantization does
        not match its tensors.
      </p>
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
