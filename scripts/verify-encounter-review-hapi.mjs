// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Synthetic HAPI FHIR acceptance for encounter reviews (row 1535, specs/encounter-review.md): starts
// `hapiproject/hapi` in a container published on 127.0.0.1 only, waits for its CapabilityStatement,
// runs packages/services/test/encounterReview.hapi.row1535.test.ts against it (the test loads the
// synthetic transaction and stops the container for the offline case), and always removes the
// container. The image must already be present; nothing is pulled.
//   DOCKER_HOST=unix://$HOME/.colima/default/docker.sock node scripts/verify-encounter-review-hapi.mjs [--port 18535] [--receipt <dir>]
import { execFile, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { promisify } from "node:util";

const run = promisify(execFile);
const { values } = parseArgs({ options: { port: { type: "string", default: "18535" }, image: { type: "string", default: "hapiproject/hapi:v8.4.0-2" }, receipt: { type: "string" } } });
const root = resolve(import.meta.dirname, "..");
const name = `orvlet-row1535-hapi-${process.pid}`;
const base = `http://127.0.0.1:${values.port}/fhir`;
const started = Date.now();
const summary = { image: values.image, container: name, base, startedAt: new Date(started).toISOString() };

async function waitForServer(deadline) {
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/metadata`, { signal: AbortSignal.timeout(5_000) });
      if (response.ok) return (await response.json()).fhirVersion;
    } catch {
      // not up yet
    }
    await new Promise((done) => setTimeout(done, 2_000));
  }
  throw new Error("HAPI FHIR did not start within 5 minutes");
}

let exitCode = 1;
try {
  await run("docker", ["image", "inspect", values.image]);
  await run("docker", ["run", "-d", "--name", name, "-p", `127.0.0.1:${values.port}:8080`, values.image]);
  summary.fhirVersion = await waitForServer(Date.now() + 300_000);
  summary.readySeconds = Math.round((Date.now() - started) / 1000);
  const child = spawn("pnpm", ["exec", "tsx", "--test", "--test-timeout=120000", "packages/services/test/encounterReview.hapi.row1535.test.ts"], {
    cwd: root,
    env: { ...process.env, ORVLET_TEST_HAPI_BASE: base, ORVLET_TEST_HAPI_CONTAINER: name },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
    process.stdout.write(chunk);
  });
  child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  exitCode = await new Promise((done) => child.on("close", (code) => done(code ?? 1)));
  summary.testExitCode = exitCode;
  summary.pass = Number(/ℹ pass (\d+)/u.exec(output)?.[1] ?? 0);
  summary.fail = Number(/ℹ fail (\d+)/u.exec(output)?.[1] ?? 0);
  summary.skipped = Number(/ℹ skipped (\d+)/u.exec(output)?.[1] ?? 0);
  summary.tests = [...output.matchAll(/^([✔✖]) (HAPI: .*?) \(/gmu)].map((match) => ({ ok: match[1] === "✔", name: match[2] }));
} catch (error) {
  summary.error = String(error?.message ?? error);
  console.error(error);
} finally {
  await run("docker", ["rm", "-f", name]).catch(() => undefined);
  const left = await run("docker", ["ps", "-a", "--filter", `name=${name}`, "--format", "{{.Names}}"]).catch(() => ({ stdout: "?" }));
  summary.containerRemoved = left.stdout.trim() === "";
  summary.finishedAt = new Date().toISOString();
  if (values.receipt) {
    await mkdir(values.receipt, { recursive: true });
    await writeFile(join(values.receipt, "hapi-run.json"), `${JSON.stringify(summary, null, 2)}\n`);
  }
  console.log(JSON.stringify(summary, null, 2));
}
process.exit(exitCode === 0 && summary.fail === 0 && summary.pass > 0 && summary.skipped === 0 ? 0 : 1);
