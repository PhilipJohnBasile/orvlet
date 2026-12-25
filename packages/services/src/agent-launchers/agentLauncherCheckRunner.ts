import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_LAUNCHER_PLACEHOLDER_KEY,
  buildAgentLauncherCommand,
  isOrvletEngineAgentLauncherEndpoint,
  type AgentLauncherCheckRecord,
  type AgentLauncherModelLimits,
  type AgentLauncherProtocol,
  type AgentLauncherRequest,
  type AgentLauncherTarget,
  type AgentLauncherTargetId,
  type NormalizedAgentLauncherEndpoint,
} from "@orvlet/shared/agent-launchers";
import { withFileLock } from "@orvlet/shared/node";
import {
  agentLauncherSetupPath,
  errorMessage,
  readOptionalText,
  runOnce,
  validateSetupText,
} from "./agentLauncherFiles.js";
import { renderAgentLauncherSetup } from "./agentLauncherConfigWriters.js";
import { createAgentLauncherCheckProxy } from "./agentLauncherCheckProxy.js";

export const AGENT_LAUNCHER_CHECK_TIMEOUT_MS = 3 * 60_000;
const CHECK_TAIL_CHARS = 400;
const MAX_CHECK_RECORDS = 200;

interface CheckResolution {
  target: AgentLauncherTarget;
  endpoint: AgentLauncherRequest["endpoint"];
  model: string;
  request: AgentLauncherRequest;
}

export interface AgentLauncherCheckRunnerDependencies {
  env(): NodeJS.ProcessEnv;
  checksPath(): string;
  now(): number;
  readState<T>(path: string): Promise<T[]>;
  writeState<T>(path: string, entries: T[]): Promise<void>;
  resolveRequest(raw: AgentLauncherRequest): CheckResolution;
  normalizedEndpoint(endpoint: AgentLauncherRequest["endpoint"]): NormalizedAgentLauncherEndpoint;
  engineAccess: {
    credential(input: { targetId: AgentLauncherTargetId; model: string; protocol: AgentLauncherProtocol }, purpose: "launch" | "setup"):
      Promise<{ endpoint: NormalizedAgentLauncherEndpoint; key: string }>;
    limits(model: string): Promise<AgentLauncherModelLimits | undefined>;
    replaceSecret(value: string, secret: string | undefined): string;
  };
  requireInstalled(target: AgentLauncherTarget): Promise<string>;
  requireSetupIfNeeded(target: AgentLauncherTarget, endpoint: NormalizedAgentLauncherEndpoint, model: string): Promise<void>;
  launchEnv(extra: Record<string, string>): Record<string, string>;
  recordPromptMeasurement(agentId: string, executable: string, characters: number, challengePromptLength: number, promptTokens?: number | null): Promise<void>;
  checkTimeoutMs?: number;
  logger?: {
    info(message: string, details?: Record<string, unknown>): void;
    warn(message: string, details?: Record<string, unknown>): void;
  };
}

function hasExactChallengeLine(output: string, challenge: string): boolean {
  const ansiSgr = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");
  const withoutAnsi = output.replace(ansiSgr, "");
  return withoutAnsi.split(/\r?\n/).some((line) => line === challenge);
}

export function createAgentLauncherCheckRunner(dependencies: AgentLauncherCheckRunnerDependencies) {
  const {
    env,
    checksPath,
    now,
    readState,
    writeState,
    resolveRequest,
    normalizedEndpoint,
    engineAccess,
    requireInstalled,
    requireSetupIfNeeded,
    launchEnv,
    recordPromptMeasurement,
    logger: log,
  } = dependencies;

  async function check({ request }: { request: AgentLauncherRequest }): Promise<AgentLauncherCheckRecord> {
    const { target, endpoint: requestedEndpoint, model } = resolveRequest(request);
    const isEngine = isOrvletEngineAgentLauncherEndpoint(requestedEndpoint);
    const credential = isEngine
      ? await engineAccess.credential({ targetId: target.id, model, protocol: requestedEndpoint.protocol }, "launch")
      : undefined;
    const endpoint = credential?.endpoint ?? normalizedEndpoint(requestedEndpoint);
    const apiKey = credential?.key;
    if (!target.checkable) throw new Error(`${target.title} has no check.`);
    const executable = await requireInstalled(target);
    await requireSetupIfNeeded(target, endpoint, model);
    const challenge = `ORVLET_CHECK_${randomBytes(16).toString("hex")}`;
    const prompt = `Reply with exactly this token and nothing else: ${challenge}`;
    const proxy = await createAgentLauncherCheckProxy({
      endpoint,
      model,
      challenge,
      ...(isEngine && apiKey ? { engineAgentKey: apiKey } : {}),
    });
    const command = buildAgentLauncherCommand({
      target,
      endpoint: proxy.endpoint,
      model,
      mode: "check",
      prompt,
    });
    let folder: string | undefined;
    const started = now();
    let outcome: { exitCode: number | null; timedOut: boolean; output: string };
    try {
      folder = await mkdtemp(join(tmpdir(), "orvlet-agent-check-"));
      const checkEnv = launchEnv(command.env);
      if (target.launchNeedsSetup && target.setup && (target.id === "pi" || target.id === "hermes")) {
        const sourcePath = agentLauncherSetupPath(target.setup, env());
        const existing = await readOptionalText(sourcePath);
        if (existing === null) throw new Error(`Set up ${target.title} before running Check.`);
        const checkLimits = isEngine ? await engineAccess.limits(model) : undefined;
        const setupText = renderAgentLauncherSetup({
          format: target.setup,
          existing,
          endpoint: proxy.endpoint,
          model,
          fileLabel: sourcePath,
          apiKey: AGENT_LAUNCHER_PLACEHOLDER_KEY,
          ...(checkLimits ? { limits: checkLimits } : {}),
        });
        validateSetupText(target.setup, setupText);
        const isolatedConfig = join(folder, "agent-config");
        await mkdir(isolatedConfig, { recursive: true, mode: 0o700 });
        const fileName = target.setup === "pi-json" ? "models.json" : "config.yaml";
        await writeFile(join(isolatedConfig, fileName), setupText, { mode: 0o600 });
        checkEnv[target.setup === "pi-json" ? "PI_CODING_AGENT_DIR" : "HERMES_HOME"] = isolatedConfig;
      }
      outcome = await runOnce(executable, command.args, folder, checkEnv, dependencies.checkTimeoutMs ?? AGENT_LAUNCHER_CHECK_TIMEOUT_MS);
    } finally {
      if (folder) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
      await proxy.close().catch(() => undefined);
    }
    const startupCharacters = proxy.firstCheckRequestCharacters();
    if (startupCharacters !== null) {
      await recordPromptMeasurement(target.id, executable, startupCharacters, prompt.length, proxy.firstCheckPromptTokens()).catch((error: unknown) =>
        log?.warn("[agent-launchers] prompt size not recorded", { targetId: target.id, error: errorMessage(error) }));
    }
    const passed = outcome.exitCode === 0 && !outcome.timedOut && hasExactChallengeLine(outcome.output, challenge) && proxy.hasVerifiedInferenceResponse();
    const record: AgentLauncherCheckRecord = {
      targetId: target.id,
      model,
      endpointOrigin: endpoint.origin,
      protocol: endpoint.protocol,
      result: passed ? "passed" : "failed",
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      durationMs: Math.max(0, now() - started),
      ...(passed ? {} : { outputTail: engineAccess.replaceSecret(outcome.output, apiKey).slice(-CHECK_TAIL_CHARS) }),
      at: now(),
    };
    await withFileLock(checksPath(), async () => {
      const checks = await readState<AgentLauncherCheckRecord>(checksPath()).catch(() => [] as AgentLauncherCheckRecord[]);
      const kept = checks.filter((entry) => !(entry.targetId === record.targetId && entry.model === record.model));
      const next = [...kept, record].slice(-MAX_CHECK_RECORDS);
      await writeState(checksPath(), next);
    });
    log?.info("[agent-launchers] check", { targetId: target.id, result: record.result, exitCode: record.exitCode });
    return record;
  }

  return { check };
}
