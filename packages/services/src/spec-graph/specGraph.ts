// Living spec graph on the Local Host (specs/spec-graph.md, "Specs tree").
import { ServiceChannels } from "@orvlet/shared";
import type { SpecGraphResult, SpecGraphWorkspaceRef } from "@orvlet/shared/spec-graph-view";
import { createServiceDescriptor } from "../descriptors.js";

export interface ISpecGraphService {
  /**
   * The spec graph of a local project as a tree view with validation problems. Reads markdown files
   * under the project folder (never follows links, skips ignored folders); writes nothing. A remote
   * workspace is refused with `reason: "remote"`.
   */
  graph(request: { workspace: SpecGraphWorkspaceRef }): Promise<SpecGraphResult>;
}

export const ISpecGraphService = createServiceDescriptor<ISpecGraphService>(ServiceChannels.SpecGraph);
