// Agent-native CLI generation (specs/app-cli-generation.md): plan a CLI wrapper plus a skill for a
// local app, show exactly what will be written, and write both files through the guarded write
// path. The service holds no model port and starts nothing: generation is a plan, an approval and
// two writes. The wrapper it writes drives the app through commands, so the agent never automates
// the app's window.
import { join } from "node:path";
import {
  appCliPaths,
  generateAppCli,
  type AppCliGeneration,
  type AppCliPlan,
} from "@orvlet/shared/app-cli-generation";
import { writeFileGuarded } from "@orvlet/shared/command-sandbox-spawn";
import type { AppCliPlanPreview } from "./appCliContract.js";

export interface AppCliWritePort {
  /** Writes one generated file under the project; the runtime wires the guarded write path. */
  write(relativePath: string, content: string): Promise<void>;
}

export type { AppCliPlanPreview } from "./appCliContract.js";

export interface IAppCliGeneratorService {
  /** Validates the plan and returns the exact bytes to write, or the reason it cannot be generated. */
  preview(plan: AppCliPlan): Promise<AppCliPlanPreview | { reason: string }>;
  /** Generates and writes both files through the port (the guarded write path in a Host). */
  generate(plan: AppCliPlan, port: AppCliWritePort): Promise<AppCliGeneration & { written: string[] }>;
  /** The paths a valid plan writes to, for the approval surface. */
  paths(plan: AppCliPlan): { wrapperPath: string; skillPath: string };
}

/** The Host's service: pure planning, and writes only through the port it is given. */
export function createAppCliGeneratorService(): IAppCliGeneratorService {
  return {
    async preview(plan) {
      const generation = generateAppCli(plan);
      if (!generation.ok) return { reason: generation.reason };
      const paths = appCliPaths(plan);
      return {
        files: [
          { path: paths.wrapperPath, content: generation.wrapper },
          { path: paths.skillPath, content: generation.skill },
        ],
      };
    },

    async generate(plan, port) {
      const generation = generateAppCli(plan);
      if (!generation.ok) return { ...generation, written: [] };
      const paths = appCliPaths(plan);
      await port.write(paths.wrapperPath, generation.wrapper);
      await port.write(paths.skillPath, generation.skill);
      return { ...generation, written: [paths.wrapperPath, paths.skillPath] };
    },

    paths(plan) {
      return appCliPaths(plan);
    },
  };
}

/**
 * The real write port: both files through the guarded write path (specs/tool-approvals.md), the
 * wrapper executable by its owner only.
 */
export function createFileAppCliWritePort(workspaceRoot: string): AppCliWritePort {
  return {
    async write(relativePath, content) {
      const path = join(workspaceRoot, relativePath);
      await writeFileGuarded(path, content, { createParents: true, mode: relativePath.endsWith("SKILL.md") ? 0o644 : 0o755 });
    },
  };
}
