import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findExecutableOnPath } from "@orvlet/shared/external-agents-node";
import { prepareSandboxedSpawn, SANDBOX_EXEC_PATH } from "@orvlet/shared/command-sandbox-spawn";
import {
  SYNTHETIC_VERIFICATION_DIAGNOSTIC_CHARACTERS,
  syntheticSampleVerificationSchema,
  type SyntheticSampleVerification,
  type SyntheticVerificationExecution,
  type SyntheticVerificationRepair,
  type SyntheticTrainingVerifierId,
  type SyntheticVerificationToolchain,
  type SyntheticVerificationUnjudgedReason,
} from "@orvlet/shared/train-and-export";

/**
 * The approved verifier executor for synthetic training samples (row 1548). Only the built-in
 * verifiers below can run; each runs one fixed harness through a locally installed toolchain with
 * no shell, a private empty working directory, a minimal environment, a time bound and an output
 * bound. The syntax verifiers compile the sample text and never execute it. The execute verifiers
 * (`python-execute`, `javascript-execute`) run the sample itself, only inside the command sandbox
 * that the agent's Bash tool and recipe success checks use (`@orvlet/shared/command-sandbox-spawn`):
 * read-only mode, network off, a private scratch folder as the only writable location, and a
 * pre-judgment probe proving that a write outside that folder is denied. Nothing is downloaded.
 */

import { DEFAULT_TIMEOUT_MS, HARNESS_VERSION, OUTPUT_LIMIT_BYTES, VERIFIERS, syntheticVerifierHarnessSHA256, type VerifierDefinition } from "./syntheticVerifierCatalogV153Row1548.js";

export { syntheticVerifierHarnessSHA256 };

/** Apple's /usr/bin/python3 is an installer stub without developer tools; running it can prompt. */
const APPLE_PYTHON_STUB = "/usr/bin/python3";
const APPLE_DEVELOPER_PYTHONS = [
  "/Library/Developer/CommandLineTools/usr/bin/python3",
  "/Applications/Xcode.app/Contents/Developer/usr/bin/python3",
];

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function fileSHA256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function cleanDiagnostic(value: string): string {
  const text = Array.from(value, (character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a) || codePoint === 0x7f ? " " : character;
  }).join("");
  return text.length > SYNTHETIC_VERIFICATION_DIAGNOSTIC_CHARACTERS ? `${text.slice(0, SYNTHETIC_VERIFICATION_DIAGNOSTIC_CHARACTERS - 1)}…` : text;
}

/** Picks the verified text: the whole response, or the single fenced code block it contains. */
export function syntheticVerificationSubject(response: string): { readonly text: string } | { readonly ambiguous: true } {
  const blocks = [...response.matchAll(/```[^\n`]*\n([\s\S]*?)```/gu)];
  if (blocks.length > 1) return { ambiguous: true };
  return { text: blocks.length === 1 ? blocks[0]![1] ?? "" : response };
}

type HarnessResult =
  | { readonly kind: "judged"; readonly ok: boolean; readonly diagnostic?: string; readonly version?: string; readonly durationMs: number }
  | { readonly kind: "unjudged"; readonly reason: "timeout" | "malformed-output" | "sandbox-unavailable"; readonly diagnostic: string; readonly durationMs: number };

export interface SyntheticVerifierRunner {
  run(input: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly stdin: string;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
    /** Caller-owned working directory (not removed by the runner); otherwise a private one is made. */
    readonly workDirectory?: string;
  }): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean; readonly overflow: boolean; readonly durationMs: number }>;
}

/** Runs one harness without a shell in its own process group, killing the group on timeout or cancel. */
export const boundedVerifierRunner: SyntheticVerifierRunner = {
  async run(input) {
    const workDirectory = input.workDirectory ?? await mkdtemp(join(tmpdir(), "orvlet-verifier-"));
    const started = Date.now();
    try {
      return await new Promise((resolve, reject) => {
        const child = spawn(input.executable, [...input.args], {
          cwd: workDirectory,
          detached: true,
          stdio: ["pipe", "pipe", "pipe"],
          env: { PATH: "/usr/bin:/bin", HOME: workDirectory, TMPDIR: workDirectory, LANG: "en_US.UTF-8", PYTHONDONTWRITEBYTECODE: "1" },
        });
        let stdout = "";
        let stderr = "";
        let bytes = 0;
        let timedOut = false;
        let overflow = false;
        let settled = false;
        const killGroup = () => {
          try {
            if (child.pid) process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        };
        const timer = setTimeout(() => { timedOut = true; killGroup(); }, input.timeoutMs);
        const onAbort = () => killGroup();
        input.signal.addEventListener("abort", onAbort, { once: true });
        const collect = (target: "stdout" | "stderr") => (chunk: Buffer) => {
          bytes += chunk.byteLength;
          if (bytes > OUTPUT_LIMIT_BYTES) {
            overflow = true;
            killGroup();
            return;
          }
          if (target === "stdout") stdout += chunk.toString("utf8");
          else stderr += chunk.toString("utf8");
        };
        child.stdout.on("data", collect("stdout"));
        child.stderr.on("data", collect("stderr"));
        child.stdin.on("error", () => undefined);
        child.on("error", (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          input.signal.removeEventListener("abort", onAbort);
          reject(error);
        });
        child.on("close", (code, signal) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          input.signal.removeEventListener("abort", onAbort);
          if (input.signal.aborted) {
            reject(input.signal.reason ?? new Error("Verification was cancelled."));
            return;
          }
          resolve({ code, signal, stdout, stderr, timedOut, overflow, durationMs: Date.now() - started });
        });
        child.stdin.end(input.stdin, "utf8");
      });
    } finally {
      if (!input.workDirectory) await rm(workDirectory, { recursive: true, force: true });
    }
  },
};

export interface SyntheticVerifierExecutorOptions {
  /** Main's environment; only its PATH is used to locate the declared toolchain. */
  readonly env: () => NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;
  readonly timeoutMs?: number;
  readonly runner?: SyntheticVerifierRunner;
  readonly now?: () => number;
  /**
   * Resolves the OS sandbox that confines executing verifiers. Defaults to Seatbelt on macOS and
   * bubblewrap on Linux when installed. Returning undefined leaves every sample unjudged.
   */
  readonly sandbox?: (env: NodeJS.ProcessEnv) => Promise<ExecutionSandbox | undefined>;
}

export interface ExecutionSandbox {
  readonly enforcement: "seatbelt" | "bubblewrap";
  readonly bubblewrapPath?: string;
}

async function defaultSandbox(env: NodeJS.ProcessEnv): Promise<ExecutionSandbox | undefined> {
  if (process.platform === "darwin") return (await exists(SANDBOX_EXEC_PATH)) ? { enforcement: "seatbelt" } : undefined;
  if (process.platform === "linux") {
    const path = await findExecutableOnPath("bwrap", { PATH: env.PATH ?? "" });
    return path ? { enforcement: "bubblewrap", bubblewrapPath: path } : undefined;
  }
  return undefined;
}

export interface SyntheticVerificationRequest {
  readonly verifierId: SyntheticTrainingVerifierId;
  readonly requireConstrainedDecode: boolean;
  readonly samples: readonly { readonly id: string; readonly response: string; readonly responseSHA256: string; readonly constrainedDecode?: boolean }[];
  readonly signal: AbortSignal;
  /**
   * Repair recipes (execute verifiers only): the broken input is judged once by the same execute
   * verifier, toolchain and sandbox, and the sibling syntax verifier is run on it for comparison.
   * Every sample record then carries that proof.
   */
  readonly repair?: { readonly brokenInput: string; readonly brokenSHA256: string };
  /** Called after each sample is judged so completed records persist before the next process starts. */
  readonly onSample: (sampleId: string, record: SyntheticSampleVerification) => Promise<void>;
}

export interface SyntheticVerifierExecutor {
  verify(request: SyntheticVerificationRequest): Promise<void>;
}

export function createSyntheticVerifierExecutorV153Row1548(options: SyntheticVerifierExecutorOptions): SyntheticVerifierExecutor {
  const runner = options.runner ?? boundedVerifierRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;

  async function resolveToolchain(command: "python3" | "node"): Promise<Omit<SyntheticVerificationToolchain, "version"> | undefined> {
    const env = await options.env();
    const path = await findExecutableOnPath(command, { PATH: env.PATH ?? "" });
    if (!path) return undefined;
    const real = await realpath(path).catch(() => undefined);
    if (!real) return undefined;
    if (path === APPLE_PYTHON_STUB || real === APPLE_PYTHON_STUB) {
      if (!(await Promise.all(APPLE_DEVELOPER_PYTHONS.map(exists))).some(Boolean)) return undefined;
    }
    return { command, path, realPath: real, sha256: await fileSHA256(real) };
  }

  async function harness(definition: VerifierDefinition, executable: string, text: string, signal: AbortSignal): Promise<HarnessResult> {
    const result = await runner.run({ executable, args: definition.args, stdin: text, timeoutMs, signal });
    if (result.timedOut) return { kind: "unjudged", reason: "timeout", diagnostic: `The verifier exceeded its ${timeoutMs} ms limit and was stopped.`, durationMs: result.durationMs };
    const malformed = (why: string): HarnessResult => ({ kind: "unjudged", reason: "malformed-output", diagnostic: cleanDiagnostic(`${why}${result.stderr.trim() ? ` ${result.stderr.trim()}` : ""}`), durationMs: result.durationMs });
    if (result.overflow) return malformed(`The verifier output exceeded ${OUTPUT_LIMIT_BYTES} bytes.`);
    if (result.code !== 0) return malformed(`The verifier exited with ${result.signal ? `signal ${result.signal}` : `status ${String(result.code)}`}.`);
    const lines = result.stdout.split("\n").filter((line) => line.trim());
    if (lines.length !== 1) return malformed("The verifier did not print exactly one result line.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[0]!) as unknown;
    } catch {
      return malformed("The verifier printed a result that is not JSON.");
    }
    const value = parsed as { orvletVerifier?: unknown; ok?: unknown; diagnostic?: unknown; version?: unknown };
    if (!value || typeof value !== "object" || value.orvletVerifier !== 1 || typeof value.ok !== "boolean"
      || (value.diagnostic !== undefined && typeof value.diagnostic !== "string") || typeof value.version !== "string"
      || (!value.ok && typeof value.diagnostic !== "string")) {
      return malformed("The verifier result does not match the harness protocol.");
    }
    return {
      kind: "judged",
      ok: value.ok,
      ...(typeof value.diagnostic === "string" ? { diagnostic: cleanDiagnostic(value.diagnostic) } : {}),
      version: cleanDiagnostic(value.version).slice(0, 200),
      durationMs: result.durationMs,
    };
  }

  const controlOutcome = (result: HarnessResult) => result.kind === "unjudged" ? "unjudged" as const : result.ok ? "passed" as const : "failed" as const;

  type ExecutionResult =
    | { readonly kind: "ran"; readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly stdout: string; readonly stderr: string; readonly durationMs: number }
    | { readonly kind: "unjudged"; readonly reason: "timeout" | "malformed-output" | "sandbox-unavailable"; readonly diagnostic: string; readonly durationMs: number };

  /** Runs a program (given its scratch folder) through the command sandbox in a fresh private scratch folder. */
  async function executeInSandbox(
    definition: VerifierDefinition,
    toolchainPath: string,
    sandbox: ExecutionSandbox,
    program: string | ((workDirectory: string) => string),
    signal: AbortSignal,
  ): Promise<ExecutionResult> {
    const workDirectory = await mkdtemp(join(tmpdir(), "orvlet-verifier-run-"));
    try {
      let wrapped: Awaited<ReturnType<typeof prepareSandboxedSpawn>>;
      try {
        wrapped = await prepareSandboxedSpawn({
          enforcement: sandbox.enforcement,
          ...(sandbox.bubblewrapPath ? { bubblewrapPath: sandbox.bubblewrapPath } : {}),
          mode: "read-only",
          network: "off",
          workspaceRoot: workDirectory,
          privateTemporaryRoot: workDirectory,
        });
      } catch (error) {
        return { kind: "unjudged", reason: "sandbox-unavailable", diagnostic: cleanDiagnostic(`The command sandbox could not be prepared: ${error instanceof Error ? error.message : String(error)}`), durationMs: 0 };
      }
      const result = await runner.run({
        executable: wrapped.file,
        args: [...wrapped.prefixArgs, toolchainPath, ...(definition.execute?.args ?? [])],
        stdin: typeof program === "function" ? program(workDirectory) : program,
        timeoutMs,
        signal,
        workDirectory,
      });
      if (result.timedOut) return { kind: "unjudged", reason: "timeout", diagnostic: `The sample exceeded its ${timeoutMs} ms limit and was stopped.`, durationMs: result.durationMs };
      if (result.overflow) return { kind: "unjudged", reason: "malformed-output", diagnostic: `The sample's output exceeded ${OUTPUT_LIMIT_BYTES} bytes and it was stopped.`, durationMs: result.durationMs };
      if (/^sandbox-exec:|sandbox_apply|^bwrap:/mu.test(result.stderr)) {
        return { kind: "unjudged", reason: "sandbox-unavailable", diagnostic: cleanDiagnostic(`The command sandbox refused to start: ${result.stderr.trim()}`), durationMs: result.durationMs };
      }
      return { kind: "ran", code: result.code, signal: result.signal, stdout: result.stdout, stderr: result.stderr, durationMs: result.durationMs };
    } finally {
      await rm(workDirectory, { recursive: true, force: true });
    }
  }

  /** Keeps the head (Node prints the error there) and the tail (Python prints it there) of stderr. */
  const stderrTail = (stderr: string) => {
    const lines = stderr.trim().split("\n");
    return lines.length <= 14 ? lines.join("\n") : [...lines.slice(0, 6), "…", ...lines.slice(-6)].join("\n");
  };

  return {
    async verify(request) {
      const definition = VERIFIERS[request.verifierId];
      const harnessSHA256 = syntheticVerifierHarnessSHA256(request.verifierId);
      const base = { verifierId: request.verifierId, harnessVersion: HARNESS_VERSION, harnessSHA256 };
      const record = (sample: { responseSHA256: string }, fields: Partial<SyntheticSampleVerification> & Pick<SyntheticSampleVerification, "outcome">) =>
        syntheticSampleVerificationSchema.parse({ ...base, responseSHA256: sample.responseSHA256, verifiedAt: now(), ...fields });
      const unjudged = (reason: SyntheticVerificationUnjudgedReason, diagnostic: string, extra: Partial<SyntheticSampleVerification> = {}) =>
        ({ outcome: "unjudged" as const, reason, diagnostic: cleanDiagnostic(diagnostic), ...extra });

      const toolchain = await resolveToolchain(definition.command);
      if (!toolchain) {
        for (const sample of request.samples) {
          if (request.signal.aborted) return;
          await request.onSample(sample.id, record(sample, unjudged("toolchain-missing", `${definition.command} was not found on this Mac's PATH, or only Apple's installer stub is present. Orvlet does not install toolchains.`)));
        }
        return;
      }

      const execute = definition.execute;
      let sandbox: ExecutionSandbox | undefined;
      if (execute) {
        sandbox = await (options.sandbox ?? defaultSandbox)(await options.env());
        if (!sandbox) {
          for (const sample of request.samples) {
            if (request.signal.aborted) return;
            await request.onSample(sample.id, record(sample, unjudged("sandbox-unavailable", "No OS command sandbox is available on this system, so generated code was not run. Orvlet never runs verifier samples unconfined.", { toolchain })));
          }
          return;
        }
      }

      // Runs one control or sample through whichever harness this verifier uses.
      const judge = async (text: string): Promise<HarnessResult & { readonly execution?: SyntheticVerificationExecution }> => {
        if (!execute || !sandbox) return harness(definition, toolchain.path, text, request.signal);
        const ran = await executeInSandbox(definition, toolchain.path, sandbox, text, request.signal);
        if (ran.kind === "unjudged") return { kind: "unjudged", reason: ran.reason, diagnostic: ran.diagnostic, durationMs: ran.durationMs };
        const ok = ran.code === 0;
        const execution: SyntheticVerificationExecution = { enforcement: sandbox.enforcement, mode: "read-only", network: "off", confinementProbe: "write-denied", exitCode: ran.code, signal: ran.signal };
        const detail = ok ? undefined : ran.code === null ? `The sample was ended by signal ${String(ran.signal)}.` : (stderrTail(ran.stderr) || `The sample exited with status ${String(ran.code)}.`);
        return { kind: "judged", ok, ...(detail ? { diagnostic: cleanDiagnostic(detail) } : {}), durationMs: ran.durationMs, execution };
      };

      // Confinement probe (executing verifiers): the sandbox must deny a write outside its scratch
      // folder before any sample is judged. A sandbox that allows it is a no-op and judges nothing.
      if (execute && sandbox) {
        const probePath = { value: "" };
        const probe = await executeInSandbox(definition, toolchain.path, sandbox, (workDirectory) => {
          probePath.value = join(dirname(workDirectory), `orvlet-verifier-probe-${randomBytes(6).toString("hex")}`);
          return execute.probe(probePath.value);
        }, request.signal);
        await rm(probePath.value, { force: true }).catch(() => undefined);
        const denied = probe.kind === "ran" && probe.code === 0 && probe.stdout.trim() === "denied";
        if (!denied) {
          const why = probe.kind === "ran" && probe.stdout.trim() === "written"
            ? "The sandbox did not deny a write outside its private scratch folder, so generated code was not run."
            : `The sandbox confinement probe did not complete (${probe.kind === "unjudged" ? probe.diagnostic : `exit ${String(probe.code)} ${stderrTail(probe.stderr)}`}), so generated code was not run.`;
          for (const sample of request.samples) {
            if (request.signal.aborted) return;
            await request.onSample(sample.id, record(sample, unjudged("sandbox-unavailable", why, { toolchain })));
          }
          return;
        }
      }

      // Positive/negative controls run first in the same toolchain: a verifier that passes the known-bad
      // control (a no-op) or fails the known-good control cannot judge any sample.
      const positive = await judge(definition.positiveControl);
      const negative = await judge(definition.negativeControl);
      const controls = { positive: controlOutcome(positive), negative: controlOutcome(negative) };
      const version = positive.kind === "judged" ? positive.version : undefined;
      const boundToolchain = { ...toolchain, ...(version ? { version } : {}) };
      if (controls.positive !== "passed" || controls.negative !== "failed") {
        const why = `Verifier controls did not behave: the known-good sample ${controls.positive} and the known-bad sample ${controls.negative}.`;
        const detail = [positive, negative].find((item) => item.kind === "unjudged")?.diagnostic;
        for (const sample of request.samples) {
          if (request.signal.aborted) return;
          await request.onSample(sample.id, record(sample, unjudged("controls-failed", detail ? `${why} ${detail}` : why, { toolchain: boundToolchain, controls })));
        }
        return;
      }
      // Repair proof: the broken input runs through the same judge as every sample, and the sibling
      // syntax verifier (with its own controls) is run on it so the two validators can be compared.
      let repair: SyntheticVerificationRepair | undefined;
      if (request.repair && execute) {
        const brokenResult = await judge(request.repair.brokenInput);
        const syntaxId = definition.command === "python3" ? "python-syntax" as const : "javascript-syntax" as const;
        const syntax = VERIFIERS[syntaxId];
        const syntaxPositive = await harness(syntax, toolchain.path, syntax.positiveControl, request.signal);
        const syntaxNegative = await harness(syntax, toolchain.path, syntax.negativeControl, request.signal);
        const syntaxResult = await harness(syntax, toolchain.path, request.repair.brokenInput, request.signal);
        const syntaxControlsOk = controlOutcome(syntaxPositive) === "passed" && controlOutcome(syntaxNegative) === "failed";
        repair = {
          brokenSHA256: request.repair.brokenSHA256,
          broken: brokenResult.kind === "unjudged"
            ? { outcome: "unjudged", reason: brokenResult.reason, diagnostic: brokenResult.diagnostic }
            : {
              outcome: brokenResult.ok ? "passed" : "failed",
              exitCode: brokenResult.execution?.exitCode ?? null,
              signal: brokenResult.execution?.signal ?? null,
              ...(brokenResult.diagnostic ? { diagnostic: brokenResult.diagnostic } : {}),
            },
          syntaxComparison: {
            verifierId: syntaxId,
            outcome: !syntaxControlsOk || syntaxResult.kind === "unjudged" ? "unjudged" : syntaxResult.ok ? "passed" : "failed",
            ...(syntaxResult.kind === "judged" && syntaxResult.diagnostic ? { diagnostic: syntaxResult.diagnostic } : {}),
          },
        };
      }
      const withRepair = repair ? { repair } : {};
      for (const sample of request.samples) {
        if (request.signal.aborted) return;
        if (request.requireConstrainedDecode && sample.constrainedDecode !== true) {
          await request.onSample(sample.id, record(sample, unjudged("constrained-decode-absent", "This recipe requires constrained decoding, and this sample was generated without it.", { toolchain: boundToolchain, controls, ...withRepair })));
          continue;
        }
        const subject = syntheticVerificationSubject(sample.response);
        if ("ambiguous" in subject) {
          await request.onSample(sample.id, record(sample, unjudged("ambiguous-sample", "The response contains more than one fenced code block, so the verified text would be ambiguous.", { toolchain: boundToolchain, controls, ...withRepair })));
          continue;
        }
        let result: Awaited<ReturnType<typeof judge>>;
        try {
          result = await judge(subject.text);
        } catch (error) {
          if (!request.signal.aborted) throw error;
          // Cancelled while this sample was in flight: persist an explicit incomplete judgment with
          // its provenance instead of leaving the sample looking as if it was never attempted.
          await request.onSample(sample.id, record(sample, unjudged("cancelled", "Verification was cancelled while this sample was running; it has no verdict.", { toolchain: boundToolchain, controls, ...withRepair })));
          throw error;
        }
        const judgedToolchain = result.kind === "judged" && result.version ? { ...toolchain, version: result.version } : boundToolchain;
        await request.onSample(sample.id, record(sample, result.kind === "unjudged"
          ? unjudged(result.reason, result.diagnostic, { toolchain: judgedToolchain, controls, durationMs: result.durationMs, ...withRepair })
          : {
            outcome: result.ok ? "passed" : "failed",
            toolchain: judgedToolchain,
            controls,
            durationMs: result.durationMs,
            ...withRepair,
            ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}),
            ...(result.execution ? { execution: result.execution } : {}),
          }));
      }
    },
  };
}
