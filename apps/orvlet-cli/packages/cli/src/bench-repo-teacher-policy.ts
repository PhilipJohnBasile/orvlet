// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import type { RepoBenchReport } from "@orvlet/shared/cli-and-ops/repo-bench-harness";
import { attemptKey, type BenchRepoAttemptRecord, readBenchFile, sha256Schema } from "./bench-repo-replay-input.js";

const architecture = z.string().max(256).regex(/^[A-Za-z][A-Za-z0-9_.-]*$/u);
const configRef = z.object({
  configFile: z.string().min(1).max(4096),
  configSha256: sha256Schema,
});
const teacherPolicy = z.object({
  schemaVersion: z.literal(1),
  manifestSourceSha256: sha256Schema,
  attemptsSha256: sha256Schema,
  student: configRef.strict(),
  studentArchitectureAliases: z.array(architecture).max(128).default([]),
  teachers: z.array(configRef.extend({ modelId: z.string().min(1).max(512) }).strict()).min(1).max(128),
}).strict();
const modelConfig = z.object({ architectures: z.array(architecture).min(1).max(32) });

async function readPinnedFile(path: string, expectedSha256: string, label: string) {
  const bytes = await readBenchFile(path, label);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expectedSha256) throw new Error(`${label} SHA-256 differs from the pinned bytes.`);
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

export async function readTeacherAuditPolicy(input: {
  path: string;
  sha256: string;
  manifestSourceSha256: string;
  attemptsSha256: string;
  modelIds: readonly string[];
  attempts: readonly BenchRepoAttemptRecord[];
}) {
  const policySha256 = sha256Schema.parse(input.sha256);
  const policy = teacherPolicy.parse(await readPinnedFile(input.path, policySha256, "Teacher audit policy"));
  if (policy.manifestSourceSha256 !== input.manifestSourceSha256 || policy.attemptsSha256 !== input.attemptsSha256) {
    throw new Error("Teacher audit policy does not bind the selected manifest and attempts.");
  }
  const roster = new Map(policy.teachers.map((teacher) => [teacher.modelId, teacher]));
  if (roster.size !== policy.teachers.length) throw new Error("Teacher audit policy has duplicate model IDs.");

  const configDirectory = dirname(input.path);
  const architectures = async (ref: z.infer<typeof configRef>, label: string) => {
    const value = await readPinnedFile(resolve(configDirectory, ref.configFile), ref.configSha256, label);
    return modelConfig.parse(value).architectures;
  };
  const studentLineage = new Set([
    ...await architectures(policy.student, "Student config"),
    ...policy.studentArchitectureAliases,
  ]);
  const attempted = new Map(input.attempts.map((item) => [attemptKey(item.modelId, item.taskId), item.servedModel ?? item.modelId]));
  const models = new Set([...input.modelIds, ...attempted.values()]);
  const matching = new Set<string>();
  for (const modelId of models) {
    const teacher = roster.get(modelId);
    if (!teacher) throw new Error(`Missing pinned teacher config for ${JSON.stringify(modelId)}.`);
    if ((await architectures(teacher, `Teacher config for ${JSON.stringify(modelId)}`)).some((name) => studentLineage.has(name))) {
      matching.add(modelId);
    }
  }

  return {
    policySha256,
    matching,
    attempted,
  };
}

export function auditTeacherPool(
  report: RepoBenchReport,
  audit: Awaited<ReturnType<typeof readTeacherAuditPolicy>>,
  suitePassed: boolean,
) {
  const eligible = report.outcomes.filter((outcome) => outcome.passed).map(({ modelId, taskId }) => {
    const teacherModelId = audit.attempted.get(attemptKey(modelId, taskId)) ?? modelId;
    return { modelId, taskId, teacherModelId, studentLineage: audit.matching.has(teacherModelId) };
  });
  const studentLineageTraceCount = eligible.filter((trace) => trace.studentLineage).length;
  const lineagePassed = eligible.length > 0 && studentLineageTraceCount * 2 <= eligible.length;
  const passed = suitePassed && lineagePassed;
  return {
    policySha256: audit.policySha256,
    passed,
    eligibleTraceCount: eligible.length,
    studentLineageTraceCount,
    reason: eligible.length === 0 ? "empty_teacher_pool"
      : !lineagePassed ? "student_lineage_cap_exceeded"
        : !suitePassed ? "benchmark_integrity_failed" : null,
    admitted: passed ? eligible : [],
  };
}
