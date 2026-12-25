// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  joinRunnerPath,
  loginShellPath,
  runOnRunner,
  shQuote,
  sshArguments,
} from "@orvlet/shared/node/runner-environments";
import type { TeacherRoute } from "@orvlet/shared/train-and-export";
import { hashRunnerFile, resolveRunnerEnvironment, runnerPython, type RunnerTrainingHost } from "./runnerTrainingRemoteRow1562.js";
import { hashRegularFile } from "./trainingEvidenceFiles.js";

/**
 * External teacher routes for on-policy distillation (row 1554, specs/teacher-distillation-v153.md,
 * "External teacher routes"). Main checks the declared revision against the teacher's weights before
 * a job exists and gives the worker one transport: HTTP to the configured URL, or a stdio relay over
 * one SSH connection to the runner's own loopback (no port forwarding; the relay reaches only
 * 127.0.0.1 on the configured port). Nothing here starts a teacher server: the user runs it.
 */
export const RELAY_FOLDER = ".orvlet/teacher-relay";
const RELAY_FILE = "orvlet_teacher_relay.py";

export interface EndpointTeacherConfig {
  readonly route: "endpoint" | "runner";
  readonly label: string;
  readonly model: string;
  readonly revisionSHA256: string;
  readonly license: string;
  readonly transport: { readonly kind: "http"; readonly baseURL: string } | { readonly kind: "stdio"; readonly argv: readonly string[]; readonly env: Record<string, string> };
  readonly requestTimeoutSeconds: number;
}

export async function prepareTeacherRoute(
  route: TeacherRoute,
  options: { readonly host: RunnerTrainingHost; readonly workerDirectory: string },
): Promise<EndpointTeacherConfig> {
  if (route.kind === "endpoint") {
    if (route.weightsPath) {
      // A Hugging Face cache path is a link to its blob; the file it names is what is hashed.
      const actual = await realpath(route.weightsPath).then(hashRegularFile).catch(() => {
        throw new Error("The teacher weights file could not be read; nothing was started.");
      });
      if (actual !== route.revisionSHA256) throw new Error(`The teacher weights file has SHA-256 ${actual.slice(0, 16)}…, not the declared revision ${route.revisionSHA256.slice(0, 16)}…; nothing was started.`);
    }
    const url = new URL(route.baseURL);
    return {
      route: "endpoint",
      label: `${route.model} at ${url.host}`,
      model: route.model,
      revisionSHA256: route.revisionSHA256,
      license: route.license,
      transport: { kind: "http", baseURL: route.baseURL.replace(/\/+$/u, "") },
      requestTimeoutSeconds: 60,
    };
  }
  const environment = await resolveRunnerEnvironment(options.host, route.environment, route.expectedIdentity);
  const weights = await hashRunnerFile(options.host, environment, route.weightsPath);
  if (weights.sha256 !== route.revisionSHA256) {
    throw new Error(`The teacher weights on ${environment.name} have SHA-256 ${weights.sha256.slice(0, 16)}…, not the declared revision ${route.revisionSHA256.slice(0, 16)}…; nothing was started.`);
  }
  // The relay is Orvlet's own file; it is sent, renamed into place and verified before use.
  const relay = await readFile(join(options.workerDirectory, RELAY_FILE));
  const relaySHA256 = createHash("sha256").update(relay).digest("hex");
  const folder = joinRunnerPath(environment.directory, RELAY_FOLDER);
  const target = `${folder}/${relaySHA256.slice(0, 16)}-${RELAY_FILE}`;
  const sent = await runOnRunner(environment, {
    remoteCommand: `mkdir -p ${loginShellPath(folder)} && cat > ${loginShellPath(`${target}.partial`)} && mv ${loginShellPath(`${target}.partial`)} ${loginShellPath(target)}`,
    input: relay,
    env: options.host.env,
    timeoutMs: 120_000,
    ...(options.host.sshProgram ? { sshProgram: options.host.sshProgram } : {}),
  });
  if (sent.exitCode !== 0) throw new Error(`Could not send the teacher relay to ${environment.name}: ${sent.stderr.trim().slice(-300)}`);
  const check = await hashRunnerFile(options.host, environment, target);
  if (check.sha256 !== relaySHA256) throw new Error("The teacher relay on the runner does not match Orvlet's file.");
  const env: Record<string, string> = {};
  for (const key of ["HOME", "PATH", "SSH_AUTH_SOCK", "LANG"] as const) {
    const value = options.host.env[key];
    if (value) env[key] = value;
  }
  return {
    route: "runner",
    label: `${route.model} on ${environment.name} (127.0.0.1:${route.port} on the runner)`,
    model: route.model,
    revisionSHA256: route.revisionSHA256,
    license: route.license,
    transport: {
      kind: "stdio",
      argv: [options.host.sshProgram ?? "ssh", ...sshArguments(environment), `${shQuote(runnerPython(environment))} ${loginShellPath(target)} --port ${route.port}`],
      env,
    },
    requestTimeoutSeconds: 120,
  };
}
