/**
 * Measurable compliance with a requested conditioning control (specs/media-conditioning-row1572.md).
 *
 * "The provider accepted the control" and "the output obeys the control" are different facts. These
 * pure functions measure the second from decoded pixels. A control with no local measurement is
 * reported `not-measured`, never `pass`.
 */
import type { MediaConditioningKind } from "./media-conditioning.js";

/** 8-bit luminance, row-major. */
export interface GrayImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array | Uint8ClampedArray;
}

/** RGBA or RGB bytes to luminance (Rec. 601). */
export function grayFromRgb(width: number, height: number, rgb: Uint8Array, channels: 3 | 4): GrayImage {
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i += 1) {
    const o = i * channels;
    data[i] = Math.round(0.299 * (rgb[o] ?? 0) + 0.587 * (rgb[o + 1] ?? 0) + 0.114 * (rgb[o + 2] ?? 0));
  }
  return { width, height, data };
}

function sameSize(a: GrayImage, b: GrayImage): void {
  if (a.width !== b.width || a.height !== b.height) {
    throw new RangeError(`Images differ in size: ${a.width}x${a.height} and ${b.width}x${b.height}.`);
  }
}

/** Sobel edge mask: 1 where the gradient magnitude exceeds `threshold` (0-1443). */
export function sobelEdges(image: GrayImage, threshold = 96): Uint8Array {
  const { width, height, data } = image;
  const edges = new Uint8Array(width * height);
  const at = (x: number, y: number): number => data[Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))] ?? 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const gx = -at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1) + at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1);
      const gy = -at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1) + at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1);
      edges[y * width + x] = Math.hypot(gx, gy) > threshold ? 1 : 0;
    }
  }
  return edges;
}

/** Fraction of `target` edge pixels that have a `candidate` edge within `tolerance` pixels. */
export function edgeRecall(target: Uint8Array, candidate: Uint8Array, width: number, height: number, tolerance: number): number {
  let total = 0;
  let hit = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (target[y * width + x] !== 1) continue;
      total += 1;
      search: for (let dy = -tolerance; dy <= tolerance; dy += 1) {
        for (let dx = -tolerance; dx <= tolerance; dx += 1) {
          const yy = y + dy;
          const xx = x + dx;
          if (yy >= 0 && yy < height && xx >= 0 && xx < width && candidate[yy * width + xx] === 1) {
            hit += 1;
            break search;
          }
        }
      }
    }
  }
  return total === 0 ? 0 : hit / total;
}

/** Edge F-score (harmonic mean of recall and precision) within `tolerance` pixels. */
export function edgeFScore(target: Uint8Array, candidate: Uint8Array, width: number, height: number, tolerance: number) {
  const recall = edgeRecall(target, candidate, width, height, tolerance);
  const precision = edgeRecall(candidate, target, width, height, tolerance);
  const f = recall + precision === 0 ? 0 : (2 * recall * precision) / (recall + precision);
  return { recall, precision, f };
}

/** Peak signal-to-noise ratio in dB; `Infinity` for identical images. */
export function psnr(a: GrayImage, b: GrayImage): number {
  sameSize(a, b);
  let sum = 0;
  for (let i = 0; i < a.data.length; i += 1) {
    const d = (a.data[i] ?? 0) - (b.data[i] ?? 0);
    sum += d * d;
  }
  const mse = sum / a.data.length;
  return mse === 0 ? Number.POSITIVE_INFINITY : 10 * Math.log10((255 * 255) / mse);
}

/** Mean absolute difference inside (mask 255) and outside (mask 0) a binary edit mask. */
export function maskedDifference(source: GrayImage, output: GrayImage, mask: GrayImage) {
  sameSize(source, output);
  sameSize(source, mask);
  let inSum = 0;
  let inCount = 0;
  let outSum = 0;
  let outCount = 0;
  for (let i = 0; i < source.data.length; i += 1) {
    const d = Math.abs((source.data[i] ?? 0) - (output.data[i] ?? 0));
    if ((mask.data[i] ?? 0) >= 128) {
      inSum += d;
      inCount += 1;
    } else {
      outSum += d;
      outCount += 1;
    }
  }
  return {
    inside: inCount === 0 ? 0 : inSum / inCount,
    outside: outCount === 0 ? 0 : outSum / outCount,
    insideFraction: inCount / (inCount + outCount),
  };
}

export type ComplianceStatus = "pass" | "fail" | "not-measured";

export interface ComplianceVerdict {
  readonly control: MediaConditioningKind;
  /** What the route reported: it accepted the control (a refusal never reaches measurement). */
  readonly availability: "accepted";
  readonly compliance: ComplianceStatus;
  readonly metric: string;
  readonly value?: number;
  readonly threshold?: number;
  /** The same metric for an unconditioned output, when one was measured. */
  readonly baseline?: number;
  readonly detail: string;
}

/** Thresholds are fixed before a run and recorded with its verdict. */
export const COMPLIANCE_THRESHOLDS = {
  /** Edge recall of the control's own edges at 3 px; row 1282 reproduced 0.92-1.00. */
  edgeRecall: 0.8,
  /** Conditioned recall must beat the unconditioned image by this margin. */
  edgeRecallGain: 0.25,
  edgeTolerancePx: 3,
  /** Mean absolute 8-bit difference allowed outside an inpaint mask. */
  maskOutsideMax: 6,
  /** Mean absolute 8-bit difference required inside the mask (the edit happened). */
  maskInsideMin: 12,
  /** PSNR of a delivered first or last frame against its reference frame. */
  framePsnrMin: 30,
  /** Pose: fraction of the control's joints an independent estimator finds within the tolerance. */
  posePckMin: 0.6,
  /** Pose joint tolerance as a fraction of the image's longer side (PCK@0.1). */
  posePckTolerance: 0.1,
  /** The conditioned PCK must beat an unconditioned output by this margin. */
  posePckGain: 0.25,
} as const;

/** Joint positions in normalized image coordinates (0-1, origin top left), by joint name. */
export type PoseKeypoints = Readonly<Record<string, { readonly x: number; readonly y: number }>>;

/** Percentage of correct keypoints: expected joints with a detected joint of the same name nearby. */
export function poseKeypointAccuracy(expected: PoseKeypoints, detected: PoseKeypoints | null, aspect: { width: number; height: number }): number {
  const names = Object.keys(expected);
  if (names.length === 0 || !detected) return 0;
  const long = Math.max(aspect.width, aspect.height);
  let hit = 0;
  for (const name of names) {
    const want = expected[name]!;
    const got = detected[name];
    if (!got) continue;
    const distance = Math.hypot((want.x - got.x) * aspect.width, (want.y - got.y) * aspect.height) / long;
    if (distance <= COMPLIANCE_THRESHOLDS.posePckTolerance) hit += 1;
  }
  return hit / names.length;
}

/**
 * A pose control: an independent pose estimator (the caller's, for example the operating system's
 * body-pose detector) finds the control skeleton's joints in the output. `detected` is null when
 * the estimator found no person, which fails the control.
 */
export function measurePoseCompliance(
  expected: PoseKeypoints,
  detected: PoseKeypoints | null,
  size: { width: number; height: number },
  estimator: string,
  unconditioned?: PoseKeypoints | null,
): ComplianceVerdict {
  const value = poseKeypointAccuracy(expected, detected, size);
  const base = unconditioned === undefined ? undefined : poseKeypointAccuracy(expected, unconditioned, size);
  const meets = value >= COMPLIANCE_THRESHOLDS.posePckMin && (base === undefined || value - base >= COMPLIANCE_THRESHOLDS.posePckGain);
  return {
    control: "pose",
    availability: "accepted",
    compliance: meets ? "pass" : "fail",
    metric: `pck@${COMPLIANCE_THRESHOLDS.posePckTolerance}`,
    value,
    threshold: COMPLIANCE_THRESHOLDS.posePckMin,
    ...(base !== undefined ? { baseline: base } : {}),
    detail: `${estimator} finds ${(value * 100).toFixed(0)}% of the control's ${Object.keys(expected).length} joints within ${COMPLIANCE_THRESHOLDS.posePckTolerance * 100}% of the image size${base === undefined ? "" : ` (unconditioned: ${(base * 100).toFixed(0)}%)`}${detected ? "" : "; it found no person"}.`,
  };
}

/** Edge, line-art and depth controls: the output keeps the control image's structure. */
export function measureStructureCompliance(
  control: "edges" | "lineart" | "depth",
  controlImage: GrayImage,
  output: GrayImage,
  unconditioned?: GrayImage,
): ComplianceVerdict {
  sameSize(controlImage, output);
  const target = sobelEdges(controlImage);
  const { width, height } = controlImage;
  const tol = COMPLIANCE_THRESHOLDS.edgeTolerancePx;
  const got = edgeRecall(target, sobelEdges(output), width, height, tol);
  const base = unconditioned ? edgeRecall(target, sobelEdges(unconditioned), width, height, tol) : undefined;
  const meets = got >= COMPLIANCE_THRESHOLDS.edgeRecall && (base === undefined || got - base >= COMPLIANCE_THRESHOLDS.edgeRecallGain);
  return {
    control,
    availability: "accepted",
    compliance: meets ? "pass" : "fail",
    metric: `edge-recall@${tol}px`,
    value: got,
    threshold: COMPLIANCE_THRESHOLDS.edgeRecall,
    ...(base !== undefined ? { baseline: base } : {}),
    detail: `Output keeps ${(got * 100).toFixed(1)}% of the ${control} control's edges${base === undefined ? "" : ` (unconditioned: ${(base * 100).toFixed(1)}%)`}.`,
  };
}

/** An inpaint mask: unchanged outside, changed inside. */
export function measureMaskCompliance(source: GrayImage, output: GrayImage, mask: GrayImage): ComplianceVerdict {
  const diff = maskedDifference(source, output, mask);
  const pass = diff.outside <= COMPLIANCE_THRESHOLDS.maskOutsideMax && diff.inside >= COMPLIANCE_THRESHOLDS.maskInsideMin;
  return {
    control: "mask",
    availability: "accepted",
    compliance: pass ? "pass" : "fail",
    metric: "mean-abs-difference-outside-mask",
    value: diff.outside,
    threshold: COMPLIANCE_THRESHOLDS.maskOutsideMax,
    detail: `Outside the mask the output differs by ${diff.outside.toFixed(2)}/255 (limit ${COMPLIANCE_THRESHOLDS.maskOutsideMax}); inside by ${diff.inside.toFixed(2)}/255 (needs at least ${COMPLIANCE_THRESHOLDS.maskInsideMin}).`,
  };
}

/** A first or last frame: the delivered video's frame at that position matches the reference. */
export function measureFrameCompliance(
  control: "first-frame" | "last-frame",
  reference: GrayImage,
  deliveredFrame: GrayImage,
): ComplianceVerdict {
  const value = psnr(reference, deliveredFrame);
  return {
    control,
    availability: "accepted",
    compliance: value >= COMPLIANCE_THRESHOLDS.framePsnrMin ? "pass" : "fail",
    metric: "psnr-db",
    value,
    threshold: COMPLIANCE_THRESHOLDS.framePsnrMin,
    detail: `The ${control === "first-frame" ? "first" : "last"} delivered frame matches its reference at ${value === Number.POSITIVE_INFINITY ? "infinite" : value.toFixed(1)} dB.`,
  };
}

const UNMEASURED: Readonly<Partial<Record<MediaConditioningKind, string>>> = {
  pose: "No pose estimator was supplied, so the skeleton in the output was not compared with the control (measurePoseCompliance takes one).",
  "subject-reference": "Subject identity needs a held-out identity metric or human review; none is bundled.",
  motion: "Motion adherence needs optical-flow or tracked-point measurement over delivered frames; none is bundled.",
  audio: "Audiovisual alignment needs an audio-visual sync measure; none is bundled.",
};

/** A control with no measurement here: availability is known, compliance is not. */
export function unmeasuredCompliance(control: MediaConditioningKind): ComplianceVerdict {
  return {
    control,
    availability: "accepted",
    compliance: "not-measured",
    metric: "none",
    detail: UNMEASURED[control] ?? `${control} has no local compliance measurement.`,
  };
}
