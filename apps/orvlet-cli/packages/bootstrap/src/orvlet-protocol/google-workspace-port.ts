import { randomUUID } from "node:crypto";
import type { GoogleWorkspacePort } from "@orvlet/contracts";
import {
  orvletGoogleWorkspaceDescribeResponseSchema,
  orvletGoogleWorkspaceExportResponseSchema,
  orvletGoogleWorkspaceEditResponseSchema,
  orvletProtocolMethods,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

const DESCRIBE_TIMEOUT_MS = 15_000;
// Create, fill and read back are several Google requests of up to 30 s each.
const EXPORT_TIMEOUT_MS = 180_000;

const UNAVAILABLE = "This Orvlet host does not offer Google Docs and Slides export.";

/**
 * ExportGoogleWorkspace (specs/google-docs-slides-export.md): asks the owning Local Host, which holds
 * the Google sign-in. The workspace is this runtime's own binding; the Host refuses any other.
 */
export function createProtocolGoogleWorkspacePort(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
): GoogleWorkspacePort {
  return {
    async describe(input) {
      try {
        const result = await context.requestClient(
          orvletProtocolMethods.interactionGoogleWorkspaceDescribe,
          { requestId: `${input.sessionId}:google-describe:${randomUUID()}`, sessionId: input.sessionId, workspace },
          orvletGoogleWorkspaceDescribeResponseSchema,
          { signal: input.abortSignal, timeoutMs: DESCRIBE_TIMEOUT_MS },
        );
        return result.ok ? { ok: true, identity: result.identity } : { ok: false, code: result.code, message: result.errorMessage };
      } catch (error) {
        if (error instanceof ProtocolRequestError && error.code === -32601) return { ok: false, code: "unavailable", message: UNAVAILABLE };
        throw error;
      }
    },
    async export(input) {
      try {
        const result = await context.requestClient(
          orvletProtocolMethods.interactionGoogleWorkspaceExport,
          {
            requestId: `${input.sessionId}:google-export:${randomUUID()}`,
            sessionId: input.sessionId,
            workspace,
            kind: input.kind,
            content: input.content,
            ...(input.folderId ? { folderId: input.folderId } : {}),
            ...(input.requestId ? { exportRequestId: input.requestId } : {}),
            ...(input.acknowledgeUncertain ? { acknowledgeUncertain: true } : {}),
          },
          orvletGoogleWorkspaceExportResponseSchema,
          { signal: input.abortSignal, timeoutMs: EXPORT_TIMEOUT_MS },
        );
        if (!result.ok) return { ok: false, code: result.code, message: result.errorMessage };
        const { ok: _ok, errorMessage: _unused, ...rest } = result as typeof result & { errorMessage?: string };
        return { ok: true, ...rest };
      } catch (error) {
        if (error instanceof ProtocolRequestError && error.code === -32601) return { ok: false, code: "unavailable", message: UNAVAILABLE };
        throw error;
      }
    },
    // In-place edits (specs/google-workspace-in-place-edit.md): the Host keeps proposals and approvals.
    async edit(input) {
      const { sessionId, abortSignal, ...request } = input;
      try {
        const result = await context.requestClient(
          orvletProtocolMethods.interactionGoogleWorkspaceEdit,
          { requestId: `${sessionId}:google-edit:${randomUUID()}`, sessionId, workspace, ...request },
          orvletGoogleWorkspaceEditResponseSchema,
          { signal: abortSignal, timeoutMs: request.action === "describe" ? DESCRIBE_TIMEOUT_MS : EXPORT_TIMEOUT_MS },
        );
        if (!result.ok) return { ok: false, code: result.code, message: result.errorMessage };
        return result;
      } catch (error) {
        if (error instanceof ProtocolRequestError && error.code === -32601) {
          return { ok: false, code: "unavailable", message: "This Orvlet host does not offer Google Docs, Sheets and Slides editing." };
        }
        throw error;
      }
    },
  };
}
