// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The Host-owned per-workspace provider switch file (specs/workspace-model-provider-switch.md,
// row 3182). One reader serves the project settings card, the model picker view and provider request
// authentication, so all three agree on the same file.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  WORKSPACE_PROVIDERS_FILE_NAME,
  clearWorkspaceProviders,
  parseWorkspaceProvidersText,
  resolveWorkspaceProviders,
  serializeWorkspaceProvidersFile,
  setWorkspaceProviderEnabled,
  workspaceProviderKey,
  type WorkspaceProvidersFile,
  type WorkspaceProvidersView,
} from "@orvlet/shared/workspace-model-providers";
import { atomicWriteText } from "#src/fs/atomicFileUtils.js";
import { resolveOrvletStorageRoot } from "#src/subagents/subagentStorage.js";

export interface WorkspaceModelProviderTarget {
  workspacePath?: string;
  workspaceIdentity?: string;
}

export interface WorkspaceModelProviderStore {
  path(): Promise<string>;
  read(): Promise<{ path: string; file: WorkspaceProvidersFile; invalid: boolean }>;
  getView(target: WorkspaceModelProviderTarget): Promise<WorkspaceProvidersView>;
  setProviderEnabled(
    target: WorkspaceModelProviderTarget & { providerId: string; enabled: boolean },
  ): Promise<WorkspaceProvidersView>;
  reset(target: WorkspaceModelProviderTarget): Promise<WorkspaceProvidersView>;
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function createWorkspaceModelProviderStore(options: {
  storageRoot?: () => Promise<string>;
} = {}): WorkspaceModelProviderStore {
  const storageRoot = options.storageRoot ?? (() => resolveOrvletStorageRoot());
  let writes: Promise<unknown> = Promise.resolve();

  const path = async (): Promise<string> => join(await storageRoot(), WORKSPACE_PROVIDERS_FILE_NAME);

  const read = async () => {
    const filePath = await path();
    const parsed = parseWorkspaceProvidersText(await readOptional(filePath));
    return { path: filePath, ...parsed };
  };

  const getView = async (target: WorkspaceModelProviderTarget): Promise<WorkspaceProvidersView> => {
    const loaded = await read();
    const projectKey = workspaceProviderKey(target);
    return {
      path: loaded.path,
      file: loaded.file,
      invalid: loaded.invalid,
      ...(projectKey ? { projectKey } : {}),
      effective: resolveWorkspaceProviders(loaded.file, projectKey),
    };
  };

  const write = (update: (file: WorkspaceProvidersFile) => WorkspaceProvidersFile | { message: string }) =>
    (writes = writes.then(async () => {
      const loaded = await read();
      // A file that could not be read is never overwritten silently.
      if (loaded.invalid) {
        throw new Error(
          `The workspace provider file could not be read (${loaded.path}). Fix or remove it before changing a provider.`,
        );
      }
      const next = update(loaded.file);
      if ("message" in next) throw new Error(next.message);
      await atomicWriteText(loaded.path, serializeWorkspaceProvidersFile(next));
    }));

  return {
    path,
    read,
    getView,
    async setProviderEnabled(target) {
      const projectKey = workspaceProviderKey(target);
      await write((file) => {
        const applied = setWorkspaceProviderEnabled(file, projectKey, target.providerId, target.enabled);
        return applied.ok ? applied.file : applied;
      });
      return getView(target);
    },
    async reset(target) {
      const projectKey = workspaceProviderKey(target);
      await write((file) => clearWorkspaceProviders(file, projectKey));
      return getView(target);
    },
  };
}
