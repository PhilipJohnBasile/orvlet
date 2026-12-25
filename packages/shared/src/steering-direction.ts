/**
 * Row 2726 (specs/specialist-factory.md): an elite-versus-generic steering direction. Given hidden-state
 * vectors taken at one layer from gate-passing ("elite") and gate-failing ("generic") outputs of a domain,
 * the direction is the difference of the class means; it is added to the residual stream at inference.
 * `steeringFileJson` writes the version-1 file the Orvlet Engine's Flint steering path reads
 * (specs/orvlet-engine-flint-steering-rows-2164-2167.md). Pure and deterministic.
 */

export interface SteeringDirection {
  readonly layer: number;
  readonly vector: readonly number[];
  readonly norm: number;
  /** Cohen-style separation of the two classes along the direction (larger is cleaner). */
  readonly separation: number;
  readonly eliteCount: number;
  readonly genericCount: number;
}

function meanOf(rows: ReadonlyArray<readonly number[]>): number[] {
  const width = rows[0]!.length;
  const sum = Array.from({ length: width }, () => 0);
  for (const row of rows) {
    if (row.length !== width) throw new Error("All activation rows must have the same width.");
    for (let i = 0; i < width; i += 1) sum[i]! += row[i]!;
  }
  return sum.map((value) => value / rows.length);
}

const dot = (a: readonly number[], b: readonly number[]) => a.reduce((total, value, index) => total + value * b[index]!, 0);

export function computeSteeringDirection(layer: number, elite: ReadonlyArray<readonly number[]>, generic: ReadonlyArray<readonly number[]>): SteeringDirection {
  if (elite.length < 2 || generic.length < 2) throw new Error("Need at least two elite and two generic activation rows.");
  const eliteMean = meanOf(elite);
  const genericMean = meanOf(generic);
  const vector = eliteMean.map((value, index) => value - genericMean[index]!);
  const norm = Math.sqrt(dot(vector, vector));
  if (!Number.isFinite(norm) || norm === 0) throw new Error("The elite and generic activations do not differ; no direction exists.");
  const unit = vector.map((value) => value / norm);
  const project = (rows: ReadonlyArray<readonly number[]>) => rows.map((row) => dot(row, unit));
  const stats = (values: number[]) => {
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    return { mean, variance: values.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, values.length - 1) };
  };
  const e = stats(project(elite));
  const g = stats(project(generic));
  const pooled = Math.sqrt((e.variance + g.variance) / 2) || Number.EPSILON;
  return { layer, vector, norm, separation: (e.mean - g.mean) / pooled, eliteCount: elite.length, genericCount: generic.length };
}

/** Add `scale * vector` to one hidden state (the steering step applied at inference). */
export function applySteering(hidden: readonly number[], direction: SteeringDirection, scale: number): number[] {
  if (hidden.length !== direction.vector.length) throw new Error("Hidden state width does not match the direction.");
  return hidden.map((value, index) => value + scale * direction.vector[index]!);
}

/** The Flint steering file (version 1, mode add). The caller picks the scale from a dev split. */
export function steeringFileJson(direction: SteeringDirection, scale: number): string {
  return JSON.stringify({ version: 1, directions: [{ layer: direction.layer, vector: direction.vector, mode: "add", scale }] });
}

export function passRateChange(baseline: { passed: number; total: number }, steered: { passed: number; total: number }): { baseline: number; steered: number; delta: number } {
  const b = baseline.total === 0 ? 0 : baseline.passed / baseline.total;
  const s = steered.total === 0 ? 0 : steered.passed / steered.total;
  return { baseline: b, steered: s, delta: s - b };
}
