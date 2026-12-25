import type { ModelSelection } from "@orvlet/shared";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { DocumentComparisonRow } from "@orvlet/shared/document-comparison";

export interface DocumentComparisonWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export interface IDocumentComparisonService {
  /** A cheap channel probe for older remote Hosts that do not register this service yet. */
  getAvailability(): Promise<{ available: true }>;
  suggestColumns(
    params: DocumentComparisonWorkspaceRef & {
      files: string[];
      selection: ModelSelection;
    },
  ): Promise<string[]>;
  extractRow(
    params: DocumentComparisonWorkspaceRef & {
      filePath: string;
      columns: string[];
      selection: ModelSelection;
      operationId: string;
    },
  ): Promise<{ filePath: string; values: string[]; truncated: boolean }>;
  cancel(params: DocumentComparisonWorkspaceRef & { operationId: string }): Promise<void>;
  saveTable(
    params: DocumentComparisonWorkspaceRef & {
      taskId: string;
      columns: string[];
      rows: DocumentComparisonRow[];
    },
  ): Promise<{ path: string; title: string }>;
}

export const IDocumentComparisonService = createServiceDescriptor<IDocumentComparisonService>(
  ServiceChannels.DocumentComparisons,
);
