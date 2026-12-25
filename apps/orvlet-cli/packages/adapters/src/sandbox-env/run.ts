// Running one command inside a portable sandbox environment (specs/portable-sandbox-environments.md):
// lease and journal admission under the environment lock, then the OS command sandbox rooted at the
// instance's work folder with the manifest's network policy, credential brokers and resource limits.
import { spawn } from "node:child_process";
import { open, realpath, rm } from "node:fs/promises";
import { constants } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { ExecutionNetworkAccessPort } from "@orvlet/contracts";
import { buildExecutionEnv } from "../exec/index.js";
import {
  CommandNetworkProxy,
  CommandSandboxSettingsStore,
  setCredentialBrokerSecretProvider,
  type NetworkProxyLease,
} from "../sandbox/index.js";
import { matchNetworkHost } from "@orvlet/shared/command-sandbox";
import { prepareSandboxedSpawn, privateTemporaryEnv } from "@orvlet/shared/command-sandbox-spawn";
import { attachParentDeathWatchdog, wrapWithParentDeathWatchdog } from "@orvlet/shared/parent-death-watchdog";
import { CHANGE_LOCK, checkLease, requireRecords, type SandboxEnvContext } from "./lifecycle.js";
import { brokerRules, requireSecrets, secretEnvName, type SandboxEnvManifest } from "./manifest.js";
import { readOwnedMarker, siblingInstances } from "./instance.js";
import { ANCHOR_REPLY_FD, ANCHOR_REQUEST_FD, containedArgv, SandboxAnchor, sweepSandbox } from "./containment.js";
import { instanceOccupants, lingering, requireInstanceUnused, type EnvironmentProcess, type TerminationReport } from "./processes.js";
import { redactText, secretPatterns, SecretRedactor } from "./redact.js";
import {
  appendJournal,
  envFolder,
  liveRunPid,
  newId,
  readJournal,
  uncertainEffects,
  withEnvLock,
} from "./store.js";

/** How long output may keep arriving after the command exited (held open by a detached process). */
const OUTPUT_GRACE_MS = 5_000;

/** Hidden paths the sandbox accepts at most (`orvlet sandbox --hide`). */
const MAX_HIDDEN = 64;

export interface RunStreams {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

export interface RunOutcome {
  effectId: string;
  exitCode: number;
  timedOut: boolean;
  refusedHosts: string[];
  droppedBytes: number;
  /** Processes the command left running that were killed after it ended. */
  stoppedProcesses: number;
  /** Processes still running or using the instance after that: the effect stays uncertain. */
  lingering: EnvironmentProcess[];
  /** The caller's signal stopped the command (exit code 130). */
  cancelled: boolean;
}

export interface RunOptions {
  /** Stops the command's process group; containment and the result follow as for every run. */
  signal?: AbortSignal;
}

function allowlistAccess(manifest: SandboxEnvManifest, refused: Set<string>): ExecutionNetworkAccessPort {
  const exact = manifest.execution.allowedHosts.filter((host) => !host.startsWith("*."));
  const patterns = manifest.execution.allowedHosts.filter((host) => host.startsWith("*."));
  return {
    async decide(request) {
      const listed = matchNetworkHost(request.host, exact) ?? matchNetworkHost(request.host, patterns);
      if (listed) return { allowed: true, allowLocalAddress: listed === "exact" && exact.includes(request.host) };
      return { allowed: false, refusal: "blocked-by-allowlist", message: `${request.host} is not in this environment's allowed hosts.` };
    },
    onRefused(request) {
      refused.add(`${request.host}:${request.port}`);
    },
  };
}

/** `sh -c 'ulimit …; exec "$@"'`: CPU seconds and file size (512-byte blocks in POSIX sh). */
function withLimits(manifest: SandboxEnvManifest, argv: readonly string[]): string[] {
  const limits: string[] = [];
  const { cpuSeconds, maxFileBytes } = manifest.execution.resources;
  if (cpuSeconds) limits.push(`ulimit -t ${cpuSeconds}`);
  if (maxFileBytes) limits.push(`ulimit -f ${Math.ceil(maxFileBytes / 512)}`);
  if (limits.length === 0) return [...argv];
  return ["/bin/sh", "-c", `${limits.join(" && ")} && exec "$@"`, "orvlet-sandbox-env", ...argv];
}

export async function runInEnvironment(
  context: SandboxEnvContext,
  name: string,
  leaseId: string,
  argv: readonly string[],
  streams: RunStreams,
  options: RunOptions = {},
): Promise<RunOutcome> {
  if (options.signal?.aborted) throw new Error("The run was cancelled before it started. Nothing was run.");
  const folder = envFolder(context.paths, name);
  const store = new CommandSandboxSettingsStore({ env: context.env });
  const enforcement = await store.detectEnforcement();
  if (enforcement === "none") throw new Error("Sandbox unavailable: this requires macOS sandbox-exec or Linux bubblewrap. Nothing was run.");
  if (enforcement === "bubblewrap") throw new Error("Sandbox environments are qualified on macOS Seatbelt only. Nothing was run.");

  // Admission: current lease, live owned instance, no uncertain effect, inputs available.
  const admitted = await withEnvLock(folder, CHANGE_LOCK, async () => {
    const { owner, approved } = await requireRecords(context, name);
    checkLease(owner, leaseId);
    const live = await readOwnedMarker(context.paths, name, owner.lease.instanceId);
    if (live.state !== "live") throw new Error(`The instance of "${name}" is not available (${live.state}); rehydrate it. Nothing was run.`);
    const uncertain = uncertainEffects(await readJournal(folder));
    if (uncertain.length > 0) {
      throw new Error(`Effect ${uncertain[0]!.effectId} has an unknown outcome; reconcile it before running more commands. Nothing was run.`);
    }
    const secrets = requireSecrets(approved.manifest, context.env);
    // Another process working in the instance folder (it may be the user's shell) blocks the run.
    await requireInstanceUnused({ instanceRoot: live.layout.root, uid: context.uid, verb: "run" });
    // A run lock left by a CLI that died is stale: its effect is already uncertain in the journal.
    if (!(await liveRunPid(folder))) await rm(join(folder, "run.lock"), { force: true });
    const lockHandle = await open(join(folder, "run.lock"), "wx", 0o600).catch((error: unknown) => {
      throw new Error("A command is already running in this environment. Nothing was run.", { cause: error });
    });
    await lockHandle.writeFile(String(process.pid));
    await lockHandle.close();
    const patterns = secretPatterns(secrets);
    const effectId = newId("e-");
    try {
      await appendJournal(folder, {
        kind: "intent",
        effectId: effectId as `e-${string}`,
        leaseId: owner.lease.id,
        instanceId: owner.lease.instanceId,
        argv: argv.map((arg) => redactText(arg, patterns)),
        at: context.now().toISOString(),
      });
    } catch (error) {
      await rm(join(folder, "run.lock"), { force: true });
      throw error;
    }
    return { manifest: approved.manifest, layout: live.layout, patterns, secrets, effectId, instanceId: owner.lease.instanceId };
  });

  const refused = new Set<string>();
  let proxy: CommandNetworkProxy | undefined;
  let proxyLease: NetworkProxyLease | undefined;
  let exitCode = 1;
  let timedOut = false;
  let cancelled = false;
  let dropped = 0;
  let spawned: Spawned | undefined;
  let report: TerminationReport | undefined;
  let containmentFailure: string | undefined;
  try {
    const { manifest, layout } = admitted;
    if (manifest.execution.network === "allowlist") {
      // The broker reads this run's secrets from the caller's environment, never the command's.
      setCredentialBrokerSecretProvider(async (secretName) => admitted.secrets.get(secretName));
      proxy = new CommandNetworkProxy();
      proxyLease = await proxy.acquire(allowlistAccess(manifest, refused), { credentialBrokers: brokerRules(manifest) });
    }
    const hidden = [context.paths.stateRoot, ...(await siblingInstances(context.paths, admitted.instanceId))];
    if (hidden.length > MAX_HIDDEN) throw new Error(`Too many other instances to hide (${hidden.length - 1}); destroy unused ones.`);
    const writableMounts: string[] = [];
    for (const mount of manifest.mounts) {
      const real = await realpath(join(layout.mounts, mount.name)).catch(() => undefined);
      if (!real) throw new Error(`Mount "${mount.name}" is missing (${mount.source}). Nothing was run.`);
      if (mount.access === "read-write") writableMounts.push(real);
    }
    const sandbox = await prepareSandboxedSpawn({
      enforcement,
      mode: "workspace-write",
      network: manifest.execution.network,
      ...(proxyLease ? { networkProxyPort: proxyLease.port } : {}),
      workspaceRoot: layout.work,
      extraWritableRoots: writableMounts,
      privateTemporaryRoot: layout.tmp,
      hiddenPaths: hidden,
    });
    sandbox.prefixArgs.push("--");
    const env = buildExecutionEnv(
      {
        unset: Object.keys(context.env).filter((key) => key.startsWith("ORVLET_BROKER_SECRET_")),
        set: {
          ...proxyLease?.env,
          ...privateTemporaryEnv(layout.tmp),
          ORVLET_COMMAND_SANDBOX: "workspace-write",
          ORVLET_SANDBOX_ENV: name,
          ORVLET_SANDBOX_ENV_BUNDLES: layout.bundles,
          ORVLET_SANDBOX_ENV_MOUNTS: layout.mounts,
        },
      },
      { processEnv: context.env },
    );
    for (const secret of manifest.secrets) delete env[secretEnvName(secret.name)];
    const result = await spawnConfined(sandbox.file, [...sandbox.prefixArgs, ...containedArgv(withLimits(manifest, argv))], layout.work, env, manifest, admitted.patterns, streams, (group, anchor) => {
      spawned = { group, anchor, ready: anchor ? anchor.ready() : Promise.reject(new Error("no anchor")) };
      spawned.ready.catch(() => undefined);
    }, options.signal);
    exitCode = result.exitCode;
    timedOut = result.timedOut;
    cancelled = result.cancelled;
    dropped = result.dropped;
  } finally {
    proxyLease?.release();
    await proxy?.close();
    if (proxy) setCredentialBrokerSecretProvider(undefined);
    // The command's process group has ended; descendants it detached (setsid, double fork) have
    // not. The run's anchor finds them by their sandbox and ends them before the result is
    // recorded. When that is impossible (the anchor is gone) no result is recorded, so the effect
    // stays uncertain until reconciled.
    report = await containRun(spawned, admitted.layout.root, context.uid).catch((error: unknown) => {
      containmentFailure = error instanceof Error ? error.message : String(error);
      return undefined;
    });
    if (report) {
      const left = lingering(report);
      await appendJournal(folder, {
        kind: "result",
        effectId: admitted.effectId as `e-${string}`,
        exitCode,
        ...(report.killed.length > 0 ? { stoppedProcesses: report.killed.length } : {}),
        ...(left.length > 0 ? { lingering: left } : {}),
        at: context.now().toISOString(),
      });
    }
    await rm(join(folder, "run.lock"), { force: true });
  }
  if (!report) {
    throw new Error(
      `Could not end the processes the command may have left running (${containmentFailure ?? "unknown error"}); effect ${admitted.effectId} is uncertain until reconciled.`,
    );
  }
  return {
    effectId: admitted.effectId,
    exitCode,
    timedOut,
    refusedHosts: [...refused],
    droppedBytes: dropped,
    stoppedProcesses: report.killed.length,
    lingering: lingering(report),
    cancelled,
  };
}

interface Spawned {
  /** The run's process group (the parent-death watchdog and the command). */
  group: number;
  anchor: SandboxAnchor | undefined;
  ready: Promise<number>;
}

/** Ends what the run left in its sandbox, then lists other processes using the instance folder. */
async function containRun(spawned: Spawned | undefined, instanceRoot: string, uid: number | null): Promise<TerminationReport> {
  // Nothing started (the spawn itself failed): nothing can be left running.
  if (!spawned) return { killed: [], remaining: [], occupants: await instanceOccupants(instanceRoot, uid) };
  const { anchor } = spawned;
  if (!anchor) throw new Error("the run has no containment anchor");
  try {
    await spawned.ready;
    const swept = await sweepSandbox(anchor, uid);
    // The sandbox is empty; what is left of the run's own group is the parent-death watcher
    // (outside the sandbox, working in the instance folder). End it so it is not an occupant.
    await endGroup(spawned.group);
    return { ...swept, occupants: await instanceOccupants(instanceRoot, uid) };
  } finally {
    anchor.quit();
  }
}

async function endGroup(group: number): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      process.kill(-group, attempt === 0 ? "SIGKILL" : 0);
    } catch {
      return;
    }
    await new Promise((resolvePause) => setTimeout(resolvePause, 20));
  }
}

async function spawnConfined(
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  manifest: SandboxEnvManifest,
  patterns: ReturnType<typeof secretPatterns>,
  streams: RunStreams,
  onSpawn: (group: number, anchor: SandboxAnchor | undefined) => void,
  signal?: AbortSignal,
): Promise<{ exitCode: number; timedOut: boolean; cancelled: boolean; dropped: number }> {
  const wrapped = wrapWithParentDeathWatchdog(file, args);
  // fd 3: parent-death watchdog; fds 4 and 5: the containment anchor's request and reply pipes.
  const child = spawn(wrapped.file, [...wrapped.args], { cwd, env, detached: true, shell: false, stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe"] });
  if (child.pid) {
    const pipes = child.stdio as unknown as ReadonlyArray<Readable | Writable | null | undefined>;
    const requests = pipes[ANCHOR_REQUEST_FD] as Writable | null | undefined;
    const replies = pipes[ANCHOR_REPLY_FD] as Readable | null | undefined;
    onSpawn(child.pid, requests && replies ? new SandboxAnchor(requests, replies) : undefined);
  }
  attachParentDeathWatchdog(child);
  const maxBytes = manifest.execution.resources.maxOutputBytes;
  const out = new SecretRedactor(patterns, maxBytes);
  const err = new SecretRedactor(patterns, maxBytes);
  child.stdout!.pipe(out).pipe(streams.stdout, { end: false });
  child.stderr!.pipe(err).pipe(streams.stderr, { end: false });
  let timedOut = false;
  let cancelled = false;
  const killGroup = () => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group may already have exited.
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup();
  }, manifest.execution.resources.timeoutSeconds * 1000);
  const onAbort = () => {
    cancelled = true;
    killGroup();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const exitCode = await new Promise<number>((resolveExit, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolveExit(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1)));
    });
    // A detached descendant may hold the output pipes open forever. Output still arriving after
    // the grace period is cut off; the caller then stops those processes.
    const drained = Promise.all([finished(out), finished(err)]);
    let grace: NodeJS.Timeout | undefined;
    const late = await Promise.race([
      drained.then(() => false),
      new Promise<boolean>((resolveLate) => {
        grace = setTimeout(() => resolveLate(true), OUTPUT_GRACE_MS);
      }),
    ]);
    clearTimeout(grace);
    if (late) {
      for (const [source, sink] of [[child.stdout!, out], [child.stderr!, err]] as const) {
        source.unpipe(sink);
        source.destroy();
        sink.end();
      }
      await drained;
    }
    return { exitCode: timedOut ? 124 : cancelled ? 130 : exitCode, timedOut, cancelled, dropped: out.dropped + err.dropped };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    (child.stdio[3] as { destroy(): void } | null)?.destroy();
  }
}

function finished(stream: NodeJS.ReadableStream): Promise<void> {
  return new Promise((resolveEnd) => {
    if ((stream as { readableEnded?: boolean }).readableEnded) resolveEnd();
    else stream.once("end", () => resolveEnd());
  });
}
