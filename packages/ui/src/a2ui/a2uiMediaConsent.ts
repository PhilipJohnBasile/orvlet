// The per-workspace list of hosts whose A2UI images may load (specs/a2ui-surfaces.md, "Media and
// consented remote images"). Kept in the existing per-workspace window-storage file of the answer-card
// state owner under a reserved address; no new store or storage key.
import { useCallback, useSyncExternalStore } from "react";
import { normalizeA2uiHost, readA2uiHosts, withA2uiHost } from "@orvlet/shared/a2ui";
import { readAnswerCardState, writeAnswerCardState, type AnswerCardStateAddress } from "@/visualization/answerCardStateStorage.js";

const COMPONENT_KEY = "imageHosts";
const address = (workspaceKey: string): AnswerCardStateAddress => ({ workspaceKey, taskId: "workspace", rowId: "a2ui-media" });

export function readA2uiImageHosts(workspaceKey: string): string[] {
  const state = readAnswerCardState(address(workspaceKey), COMPONENT_KEY) as { hosts?: unknown } | undefined;
  return readA2uiHosts(state?.hosts);
}

const listeners = new Set<() => void>();

function writeHosts(workspaceKey: string, hosts: string[]): void {
  writeAnswerCardState(address(workspaceKey), COMPONENT_KEY, hosts.length ? { hosts } : {});
  for (const listener of listeners) listener();
}

export function allowA2uiImageHost(workspaceKey: string, host: string): void {
  writeHosts(workspaceKey, withA2uiHost(readA2uiImageHosts(workspaceKey), host));
}

export function revokeA2uiImageHost(workspaceKey: string, host: string): void {
  const normalized = normalizeA2uiHost(host);
  writeHosts(
    workspaceKey,
    readA2uiImageHosts(workspaceKey).filter((entry) => entry !== normalized),
  );
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

/** The allowed hosts of a workspace; `allow` and `revoke` are no-ops without a workspace key. */
export function useA2uiImageHosts(workspaceKey: string | null) {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => (workspaceKey ? JSON.stringify(readA2uiImageHosts(workspaceKey)) : "[]"),
    () => "[]",
  );
  const allow = useCallback((host: string) => workspaceKey && allowA2uiImageHost(workspaceKey, host), [workspaceKey]);
  const revoke = useCallback((host: string) => workspaceKey && revokeA2uiImageHost(workspaceKey, host), [workspaceKey]);
  return { hosts: JSON.parse(snapshot) as string[], allow, revoke };
}
