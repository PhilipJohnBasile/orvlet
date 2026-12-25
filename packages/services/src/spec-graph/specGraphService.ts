// Local Host implementation of the Specs tree (specs/spec-graph.md). It reads the project's markdown
// specs with asynchronous file calls and answers a view; it owns no files and writes nothing.
import { lstat, readFile, readdir } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  SPEC_GRAPH_REMOTE_UNSUPPORTED,
  SpecIndex,
  SpecIndexState,
  buildSpecGraphView,
  validateGraph,
  type SpecDirEntry,
  type SpecFileSystem,
  type SpecGraphResult,
} from "@orvlet/shared/spec-graph";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { resolveKnowledgeWorkspace } from "../knowledge/knowledgeModel.js";
import type { ISpecGraphService } from "./specGraph.js";

const logger = createServiceLogger("spec-graph");
const MAX_CACHED_PROJECTS = 4;

/** The Host's file access for the index: no links are followed and every call is asynchronous. */
export function createNodeSpecFileSystem(): SpecFileSystem {
  return {
    async listDirectory(path) {
      try {
        const entries = await readdir(path, { withFileTypes: true });
        return entries.map((entry): SpecDirEntry => ({
          name: entry.name,
          kind: entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
        }));
      } catch {
        return null;
      }
    },
    async stat(path) {
      try {
        const info = await lstat(path);
        return info.isFile() ? { mtimeMs: info.mtimeMs, sizeBytes: info.size } : null;
      } catch {
        return null;
      }
    },
    readText: (path) => readFile(path, "utf8"),
  };
}

export interface CreateSpecGraphServiceOptions {
  fileSystem?: SpecFileSystem;
}

export function createSpecGraphService(options: CreateSpecGraphServiceOptions = {}): ISpecGraphService {
  const fileSystem = options.fileSystem ?? createNodeSpecFileSystem();
  const states = new Map<string, SpecIndexState>();
  return {
    async graph(request): Promise<SpecGraphResult> {
      const ref = request?.workspace;
      const resolved = resolveKnowledgeWorkspace(ref ?? null);
      if (!resolved || !ref || !isAbsolute(ref.workspacePath)) {
        return { state: "unavailable", reason: "no-workspace", message: "Open a project folder to see its specs." };
      }
      if (resolved.remote) {
        return { state: "unavailable", reason: "remote", message: SPEC_GRAPH_REMOTE_UNSUPPORTED };
      }
      const key = ref.workspacePath;
      let state = states.get(key);
      if (!state) {
        if (states.size >= MAX_CACHED_PROJECTS) states.delete(states.keys().next().value as string);
        state = new SpecIndexState();
        states.set(key, state);
      }
      try {
        const graph = await new SpecIndex(key, fileSystem, state).graph();
        return { state: "ready", view: buildSpecGraphView(graph, validateGraph(graph)) };
      } catch (error) {
        logger.warn(undefined, "spec graph failed", { message: error instanceof Error ? error.message : String(error) });
        return { state: "unavailable", reason: "failed", message: "The specs could not be read." };
      }
    },
  };
}
