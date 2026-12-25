import { chmod, mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  getAgentLauncherTarget,
  isOrvletEngineAgentLauncherEndpoint,
  type AgentLauncherModelLimits,
  type AgentLauncherProtocol,
  type AgentLauncherRequest,
  type AgentLauncherSetupFormat,
  type AgentLauncherSetupPreview,
  type AgentLauncherSetupRecord,
  type AgentLauncherTarget,
  type NormalizedAgentLauncherEndpoint,
} from "@orvlet/shared/agent-launchers";
import { diffLines } from "@orvlet/shared/skill-suggestions";
import { withFileLock } from "@orvlet/shared/node";
import { writeTextThroughLink } from "#src/fs/linkPreservingWrite.js";
import { agentLauncherSetupPath, readOptionalText, sha256, validateSetupText } from "./agentLauncherFiles.js";
import { renderAgentLauncherSetup } from "./agentLauncherConfigWriters.js";
import type { AgentLauncherEngineAccess } from "./agentLauncherEngineAccess.js";

const HIDDEN_ENGINE_AGENT_KEY = "[hidden Orvlet agent key]";

interface SetupResolution {
  target: AgentLauncherTarget;
  endpoint: AgentLauncherRequest["endpoint"];
  model: string;
  request: AgentLauncherRequest;
}

interface InternalSetupPreview extends AgentLauncherSetupPreview {
  format: AgentLauncherSetupFormat;
  target: AgentLauncherTarget;
  endpoint: NormalizedAgentLauncherEndpoint;
  model: string;
  engineSource: boolean;
}

export interface AgentLauncherSetupControllerDependencies {
  env(): NodeJS.ProcessEnv;
  stateDir(): string;
  setupsPath(): string;
  now(): number;
  readState<T>(path: string): Promise<T[]>;
  writeState<T>(path: string, entries: T[]): Promise<void>;
  resolveRequest(raw: AgentLauncherRequest): SetupResolution;
  normalizedEndpoint(endpoint: AgentLauncherRequest["endpoint"]): NormalizedAgentLauncherEndpoint;
  engineAccess: {
    setupEndpoint(protocol: AgentLauncherProtocol): Promise<NormalizedAgentLauncherEndpoint>;
    credential(input: { targetId: string; model: string; protocol: AgentLauncherProtocol }, purpose: "launch" | "setup"):
      Promise<{ endpoint: NormalizedAgentLauncherEndpoint; key: string }>;
    /** The Engine's loaded-context limits for the model, when a client config should carry them (row 2194). */
    limits?(model: string): Promise<AgentLauncherModelLimits | undefined>;
  };
  agentKeyAccess?: AgentLauncherEngineAccess;
  logger?: { info(message: string, details?: Record<string, unknown>): void };
}

export function createAgentLauncherSetupController(dependencies: AgentLauncherSetupControllerDependencies) {
  const { env, stateDir, setupsPath, now, readState, writeState, resolveRequest, normalizedEndpoint, logger } = dependencies;

  async function computePreview(raw: AgentLauncherRequest): Promise<InternalSetupPreview> {
    const { target, endpoint: requestedEndpoint, model } = resolveRequest(raw);
    if (!target.setup) throw new Error(`${target.title} has no Set up; use Launch.`);
    const engineSource = isOrvletEngineAgentLauncherEndpoint(requestedEndpoint);
    const endpoint = engineSource
      ? await dependencies.engineAccess.setupEndpoint(requestedEndpoint.protocol)
      : normalizedEndpoint(requestedEndpoint);
    const path = agentLauncherSetupPath(target.setup, env());
    const before = await readOptionalText(path);
    const limits = engineSource ? await dependencies.engineAccess.limits?.(model) : undefined;
    const after = renderAgentLauncherSetup({
      format: target.setup,
      existing: before,
      endpoint,
      model,
      fileLabel: path,
      ...(engineSource ? { apiKey: HIDDEN_ENGINE_AGENT_KEY } : {}),
      ...(limits ? { limits } : {}),
    });
    return {
      targetId: target.id,
      path,
      exists: before !== null,
      beforeSha256: before === null ? "" : sha256(before),
      previewSha256: sha256(after),
      after,
      diff: diffLines(before ?? "", after),
      format: target.setup,
      target,
      endpoint,
      model,
      engineSource,
    };
  }

  return {
    async previewSetup({ request }: { request: AgentLauncherRequest }): Promise<AgentLauncherSetupPreview> {
      const preview = await computePreview(request);
      return {
        targetId: preview.targetId,
        path: preview.path,
        exists: preview.exists,
        beforeSha256: preview.beforeSha256,
        previewSha256: preview.previewSha256,
        after: preview.after,
        diff: preview.diff,
      };
    },

    async applySetup({ request, beforeSha256, previewSha256 }: {
      request: AgentLauncherRequest;
      beforeSha256: string;
      previewSha256?: string;
    }): Promise<AgentLauncherSetupRecord> {
      return await withFileLock(setupsPath(), async () => {
        const preview = await computePreview(request);
        if (preview.beforeSha256 !== beforeSha256) {
          throw new Error(`${preview.path} changed since the preview. Review the change again.`);
        }
        if (previewSha256 !== undefined && preview.previewSha256 !== previewSha256) {
          throw new Error("The endpoint, model or Engine gateway changed since the preview. Review the change again.");
        }
        let currentBeforeWrite = await readOptionalText(preview.path);
        const currentSha256 = currentBeforeWrite === null ? "" : sha256(currentBeforeWrite);
        if (currentSha256 !== preview.beforeSha256) {
          throw new Error(`${preview.path} changed while applying the preview. Review the change again.`);
        }
        const { endpoint: requestedEndpoint } = resolveRequest(request);
        let endpoint = preview.endpoint;
        let after = preview.after;
        if (preview.engineSource) {
          if (!isOrvletEngineAgentLauncherEndpoint(requestedEndpoint)) throw new Error("The launcher source changed since the preview.");
          const credential = await dependencies.engineAccess.credential({
            targetId: preview.target.id,
            model: preview.model,
            protocol: requestedEndpoint.protocol,
          }, "setup");
          if (credential.endpoint.base !== preview.endpoint.base) {
            throw new Error("The Orvlet Engine gateway changed since the preview. Review the change again.");
          }
          endpoint = credential.endpoint;
          const applyLimits = await dependencies.engineAccess.limits?.(preview.model);
          after = renderAgentLauncherSetup({
            format: preview.format,
            existing: currentBeforeWrite,
            endpoint,
            model: preview.model,
            fileLabel: preview.path,
            apiKey: credential.key,
            ...(applyLimits ? { limits: applyLimits } : {}),
          });
        } else {
          endpoint = normalizedEndpoint(requestedEndpoint);
          if (endpoint.base !== preview.endpoint.base) throw new Error("The launcher endpoint changed since the preview. Review the change again.");
        }
        currentBeforeWrite = await readOptionalText(preview.path);
        const latestSha256 = currentBeforeWrite === null ? "" : sha256(currentBeforeWrite);
        if (latestSha256 !== preview.beforeSha256) {
          throw new Error(`${preview.path} changed while applying the preview. Review the change again.`);
        }
        validateSetupText(preview.format, after);
        const { model, target } = preview;
        const backupsDir = join(stateDir(), "backups", target.id);
        await mkdir(backupsDir, { recursive: true, mode: 0o700 });
        let backupPath: string | null = null;
        if (currentBeforeWrite !== null) {
          backupPath = join(backupsDir, `${now()}-${basename(preview.path)}`);
          await writeFile(backupPath, currentBeforeWrite, { mode: 0o600 });
          await chmod(backupPath, 0o600);
        }
        // A linked config (dotfiles) is written at the link's target, keeping the link and the mode.
        await writeTextThroughLink(preview.path, after);
        const record: AgentLauncherSetupRecord = {
          targetId: target.id,
          path: preview.path,
          backupPath,
          writtenSha256: sha256(after),
          endpointOrigin: endpoint.origin,
          model,
          at: now(),
        };
        const setups = await readState<AgentLauncherSetupRecord>(setupsPath());
        // Repeated setup over our unchanged write retains the original restore point.
        const previous = setups.find((entry) => entry.targetId === target.id);
        if (previous && preview.beforeSha256 === previous.writtenSha256) {
          record.backupPath = previous.backupPath;
          if (backupPath) await rm(backupPath, { force: true });
        }
        await writeState(setupsPath(), [...setups.filter((entry) => entry.targetId !== target.id), record]);
        logger?.info("[agent-launchers] set up", { targetId: target.id });
        return record;
      });
    },

    async restoreSetup({ targetId, force }: { targetId: string; force?: boolean }): Promise<{ restored: "backup" | "deleted" }> {
      const target = getAgentLauncherTarget(targetId);
      if (!target?.setup) throw new Error("Unknown agent.");
      return await withFileLock(setupsPath(), async () => {
        const setups = await readState<AgentLauncherSetupRecord>(setupsPath());
        const record = setups.find((entry) => entry.targetId === target.id);
        if (!record) throw new Error(`${target.title} was not set up by Orvlet.`);
        const current = await readOptionalText(record.path);
        if (current !== null && sha256(current) !== record.writtenSha256 && force !== true) {
          throw new Error(`${record.path} changed after Orvlet set it up. Restore anyway replaces those changes.`);
        }
        if (dependencies.agentKeyAccess) {
          const keys = await dependencies.agentKeyAccess.agentLauncherKeys();
          for (const key of keys.filter((entry) => entry.targetId === target.id)) {
            await dependencies.agentKeyAccess.agentLauncherKeyRevoke(key.id);
          }
        }
        let restored: "backup" | "deleted";
        if (record.backupPath) {
          const backup = await readOptionalText(record.backupPath);
          if (backup === null) throw new Error(`The backup ${record.backupPath} is missing.`);
          await writeTextThroughLink(record.path, backup);
          restored = "backup";
        } else {
          await unlink(record.path).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          });
          restored = "deleted";
        }
        await writeState(setupsPath(), setups.filter((entry) => entry.targetId !== target.id));
        logger?.info("[agent-launchers] restored", { targetId: target.id, restored });
        return { restored };
      });
    },
  };
}
