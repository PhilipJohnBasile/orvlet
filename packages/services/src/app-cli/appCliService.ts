// Local Host implementation of IAppCliService (specs/app-cli-generation.md): the Host owns the
// project path, so the write port is built here and never crosses the IPC boundary.
import { isAbsolute } from "node:path";
import type { AppCliGenerateResult, AppCliPlanPreview, IAppCliService } from "./appCliContract.js";
import { createAppCliGeneratorService, createFileAppCliWritePort, type IAppCliGeneratorService } from "./appCliGeneratorService.js";

export function createAppCliService(generator: IAppCliGeneratorService = createAppCliGeneratorService()): IAppCliService {
  return {
    async preview({ plan }): Promise<AppCliPlanPreview | { reason: string }> {
      return generator.preview(plan);
    },
    async generate({ workspacePath, plan }): Promise<AppCliGenerateResult> {
      const root = workspacePath.trim();
      if (!root || !isAbsolute(root)) return { reason: "Open a local project before generating a CLI." };
      const result = await generator.generate(plan, createFileAppCliWritePort(root));
      return result.ok ? { written: result.written } : { reason: result.reason };
    },
  };
}
