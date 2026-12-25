// Shared presentation helpers for the Weight-Space Programming workspace (ledger row 3016).
import type { WeightEdit, WeightFileView, WeightSpaceRequest, WeightSpaceResponse } from "@orvlet/shared/weight-space";

export type WeightSpaceCall = (request: WeightSpaceRequest) => Promise<WeightSpaceResponse>;

export const DEFAULT_KERNEL = `# IMPROVE: a bounded forward-pass notebook. No training, no gradients.
ids = ws.encode("def add(a, b):\\n    return")
print("base", ws.top(ws.forward(ids), 5))

# Propose a targeted column edit, exactly like the article's weight-space repair.
ws.zero_columns("model.layers.11.mlp.down_proj.weight", 0, 64)
print("planned", ws.edits())

# A real forward pass over the edited weights; the counter above never goes past the budget.
print("edited", ws.top(ws.forward(ids), 5))
`;

export function formatCount(value: number): string {
  return value.toLocaleString("en-US");
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function formatProbability(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

export function tensorLabel(inspection: WeightFileView | undefined, name: string): string {
  const tensor = inspection?.tensors.find((row) => row.name === name);
  return tensor ? `${tensor.name} · ${tensor.shape.join("×")} ${tensor.dtype}` : name;
}

export function editableTensors(inspection: WeightFileView | undefined) {
  return (inspection?.tensors ?? []).filter((tensor) => tensor.shape.length >= 1);
}

/** Drop preview-only fields so the IPC schema sees exactly its five edit keys. */
export function toWeightEdit(edit: WeightEdit): WeightEdit {
  return { tensor: edit.tensor, op: edit.op, axis: edit.axis, from: edit.from, to: edit.to, factor: edit.factor };
}

/** A stable test id that does not depend on the dots in a tensor name. */
export function tensorTestId(index: number): string {
  return `weight-space-tensor-${index}`;
}
