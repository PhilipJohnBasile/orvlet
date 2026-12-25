/**
 * Workspace prepare RPC protocol and receiver.
 *
 * Rationale: useWorkspacePrepare.ts keeps only a single-purpose lightweight decision entry point;
 * read-only workspace presentation (mode/slash commands); model-selection facts are supplied by the host view according to objectives.
 */
import type { IOrvletSessionService } from "@orvlet/services";
import { type OrvletProvider, type OrvletWorkspacePrepareResult } from "@orvlet/shared";
import { getChatErrorMessage } from "@/lib/chatPrepareError.js";
import { logger } from "@/logger.js";
import { orvletWorkspacePresentationToConfigOptions } from "@/lib/orvletSessionProjection.js";

export async function prepareWorkspaceWithOrvletSessionService(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  provider: OrvletProvider;
  orvletSessionService: Pick<IOrvletSessionService, "readWorkspacePresentation">;
}): Promise<OrvletWorkspacePrepareResult> {
  const startedAt = Date.now();
  logger.info("[orvlet-workspace-presentation] workspace prepare start", {
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity ?? null,
    provider: params.provider,
  });

  let presentation: Awaited<ReturnType<IOrvletSessionService["readWorkspacePresentation"]>>;
  try {
    presentation = await params.orvletSessionService.readWorkspacePresentation({
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity,
    });
  } catch (error) {
    logger.warn("[orvlet-workspace-presentation] readWorkspacePresentation failed", {
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity ?? null,
      provider: params.provider,
      durationMs: Date.now() - startedAt,
      error: getChatErrorMessage(error),
    });
    throw error;
  }

  const readPresentationDurationMs = Date.now() - startedAt;
  const configOptions = orvletWorkspacePresentationToConfigOptions(presentation.mode);
  const totalDurationMs = Date.now() - startedAt;
  logger.info("[orvlet-workspace-presentation] readWorkspacePresentation done", {
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity ?? null,
    provider: params.provider,
    readPresentationDurationMs,
    totalDurationMs,
    configOptionsCount: configOptions.length,
    modeCurrent: presentation.mode,
  });

  return {
    workspacePath: params.workspacePath,
    preparedSessionId: "",
    version: "Orvlet Protocol/1",
    provider: params.provider,
    configOptions,
    slashCommands: presentation.slashCommands,
  };
}
