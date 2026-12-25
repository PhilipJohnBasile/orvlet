// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Row 1554 external teacher routes (specs/teacher-distillation-v153.md, "External teacher routes"):
 * the request shape for a teacher the user runs themselves, and the rule that admits it.
 */
import { z } from "zod";
import type { DistillationObjectiveRequest } from "./teacherDistillationV153.js";

const absolutePath = z.string().min(1).max(4096).startsWith("/");
const digest = z.string().regex(/^[0-9a-f]{64}$/u);

/** Licenses whose model outputs may train another model (the worker's reuse rule; row 1552-1554). */
export const TEACHER_REUSE_LICENSES = ["apache-2.0", "mit", "bsd-3-clause", "bsd-2-clause", "cc0-1.0", "cc-by-4.0"] as const;
/** The OpenAI completions contract returns at most 20 top log-probabilities per position. */
export const ENDPOINT_TEACHER_MAX_TOP_K = 20;

const endpointModelName = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/u, "Use the model name the server reports.");

/** True for `https://` and for `http://` on a loopback host only, without credentials, query or fragment. */
export function isAllowedTeacherEndpointURL(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === "https:") return url.hostname.length > 0;
  if (url.protocol !== "http:") return false;
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.hostname.endsWith(".localhost");
}

/**
 * Row 1554 external teacher routes (specs/teacher-distillation-v153.md, "External teacher routes"): a
 * server the user configured that speaks OpenAI `/v1/completions` with token-id prompts and id-bearing
 * top log-probabilities, either at a URL (loopback or https) or on the user's runner's own loopback
 * (reached through an SSH stdio relay, never a port forward). The revision is the SHA-256 of the
 * teacher's weights file, which Main verifies before the job starts when the file is named.
 */
export const teacherRouteSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("endpoint"),
      baseURL: z.string().min(8).max(512).refine(isAllowedTeacherEndpointURL, "Use https://, or http:// on this Mac's loopback, without credentials."),
      model: endpointModelName,
      revisionSHA256: digest,
      /** The weights file on this Mac; when given, Main hashes it and refuses a different revision. */
      weightsPath: absolutePath.optional(),
      license: z.enum(TEACHER_REUSE_LICENSES),
    })
    .strict(),
  z
    .object({
      kind: z.literal("runner"),
      environment: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/u),
      expectedIdentity: z.string().min(1).max(1024),
      /** The teacher server's port on the runner's own loopback. */
      port: z.number().int().min(1).max(65_535),
      model: endpointModelName,
      revisionSHA256: digest,
      /** The weights file on the runner; Main hashes it there and refuses a different revision. */
      weightsPath: z.string().min(2).max(4096).regex(/^\/[A-Za-z0-9._/+@-]+$/u),
      license: z.enum(TEACHER_REUSE_LICENSES),
    })
    .strict(),
]);
export type TeacherRoute = z.infer<typeof teacherRouteSchema>;

/** Why a start request's teacher selection is invalid, or null. */
export function distillationTeacherProblem(request: { teacherModel?: string | undefined; teacherRoute?: TeacherRoute | undefined; objective: DistillationObjectiveRequest }): string | null {
  if ((request.teacherModel === undefined) === (request.teacherRoute === undefined)) return "Choose either a Library teacher or a teacher endpoint.";
  if (request.teacherRoute) {
    if (request.objective.kind !== "on-policy" || request.objective.payload !== "topk") return "An endpoint teacher serves on-policy top-k distillation only.";
    if ((request.objective.topK ?? 0) > ENDPOINT_TEACHER_MAX_TOP_K) return `An endpoint teacher returns at most ${ENDPOINT_TEACHER_MAX_TOP_K} top log-probabilities per position.`;
  }
  return null;
}

/** What a report records about an external teacher route (`teacherRoute` in `report.json`). */
export const teacherRouteReportSchema = z
  .object({
    kind: z.enum(["endpoint", "runner"]),
    label: z.string().max(300),
    model: z.string().max(200),
    systemFingerprint: z.string().max(200).nullable(),
    probe: z.object({ positions: z.number().int().nonnegative(), topK: z.number().int().positive() }).strict().nullable(),
    requests: z.number().int().nonnegative().optional(),
    errors: z.number().int().nonnegative().optional(),
    errorSamples: z.array(z.string().max(300)).max(3).optional(),
  })
  .strict();
