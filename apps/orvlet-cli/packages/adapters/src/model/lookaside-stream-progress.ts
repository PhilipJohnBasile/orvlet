// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { AsyncLocalStorage } from "node:async_hooks";
import type { LanguageModelMiddleware } from "ai";
import { getCurrentModelInvocationContext } from "@orvlet/contracts";
import { lookasideWorkspaceAuthorityKey, type LookasideWorkspacePort } from "./lookaside-workspace-port.js";

// Derived per-request diagnostic preference only. Fetch admission never uses this as authority.
const suppressAutomaticProgress = new AsyncLocalStorage<boolean>();
export function requestsNativePromptProgress(): boolean { return suppressAutomaticProgress.getStore() !== true; }

export function lookasideStreamProgressMiddleware(workspace: LookasideWorkspacePort): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",
    wrapStream: async ({ doStream }) => {
      if (getCurrentModelInvocationContext()?.engineSpeculationRequest === "off") return doStream();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let admitted = false;
      try {
        const authority = await Promise.race([
          Promise.resolve(workspace.authority()),
          new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 250); }),
        ]);
        admitted = lookasideWorkspaceAuthorityKey(authority) !== undefined;
      } catch {
        // A private settings failure keeps ordinary streaming and its existing progress behavior.
      } finally { if (timer) clearTimeout(timer); }
      return suppressAutomaticProgress.run(admitted, doStream);
    },
  };
}
