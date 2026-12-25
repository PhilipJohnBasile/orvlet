// Folder trust as a prerequisite for workspace hooks (specs/tool-approvals.md, "Folder trust").
// Wraps the Host's hook policy provider: in a folder without an explicit `trusted` decision (also on
// a host the desktop never migrated, specs/project-config-trust.md), the policy is `deny`, so no
// project hook runs and no hook review is offered. In a trusted folder the wrapped policy applies
// unchanged and every hook declaration still needs its own trust.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { WorkspaceHookPolicy } from "@orvlet/contracts";
import type { WorkspaceHookPolicyChange, WorkspaceHookPolicyProvider } from "@orvlet/core";
import {
  FOLDER_TRUST_PATH_SEGMENTS,
  isFolderTrustedForAutomation,
  parseFolderTrustText,
  type FolderTrustFile,
} from "@orvlet/shared/folder-trust";

export const FOLDER_UNTRUSTED_HOOK_POLICY: WorkspaceHookPolicy = Object.freeze({
  mode: "deny",
  reason: "This folder is not trusted. Trust it in Orvlet to allow its hooks.",
  policyRevision: "folder-trust:untrusted:v1",
}) as WorkspaceHookPolicy;

export function resolveFolderTrustFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || homedir();
  return join(home, ...FOLDER_TRUST_PATH_SEGMENTS);
}

interface FolderTrustSnapshot {
  file: FolderTrustFile | null;
  readError: boolean;
}

export async function loadFolderTrustSnapshot(
  filePath: string,
  read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<FolderTrustSnapshot> {
  let text: string;
  try {
    text = await read(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file: null, readError: false };
    return { file: null, readError: true };
  }
  const parsed = parseFolderTrustText(text);
  return parsed.ok ? { file: parsed.file, readError: false } : { file: null, readError: true };
}

export class FolderTrustWorkspaceHookPolicyProvider implements WorkspaceHookPolicyProvider {
  // Until the first read completes nothing is known; fail closed.
  private snapshot: FolderTrustSnapshot = { file: null, readError: true };
  private refreshTail = Promise.resolve();
  private readonly listeners = new Set<(change: WorkspaceHookPolicyChange) => void>();
  private readonly knownIdentities = new Set<string>();

  constructor(
    private readonly base: WorkspaceHookPolicyProvider,
    private readonly options: {
      filePath: string;
      read?: (path: string) => Promise<string>;
    },
  ) {
    base.subscribe((change) => {
      if (change.workspaceIdentity && !this.isTrusted(change.workspaceIdentity)) return;
      this.emit(change);
    });
  }

  private isTrusted(workspaceIdentity: string): boolean {
    return isFolderTrustedForAutomation({
      file: this.snapshot.file,
      readError: this.snapshot.readError,
      key: workspaceIdentity,
    });
  }

  getPolicy(workspaceIdentity: string): WorkspaceHookPolicy {
    this.knownIdentities.add(workspaceIdentity);
    return this.isTrusted(workspaceIdentity)
      ? this.base.getPolicy(workspaceIdentity)
      : FOLDER_UNTRUSTED_HOOK_POLICY;
  }

  subscribe(listener: (change: WorkspaceHookPolicyChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Session activation and dispatch may overlap. Serialize reads so a previous request
  // cannot replace a later revocation. Each caller gets its own fresh observation.
  refresh(): Promise<void> {
    const refresh = this.refreshTail.then(() => this.readDecisions());
    this.refreshTail = refresh.catch(() => undefined);
    return refresh;
  }

  private async readDecisions(): Promise<void> {
    const before = new Map(
      [...this.knownIdentities].map((identity) => [identity, this.isTrusted(identity)]),
    );
    this.snapshot = await loadFolderTrustSnapshot(this.options.filePath, this.options.read);
    for (const [identity, wasTrusted] of before) {
      if (this.isTrusted(identity) !== wasTrusted) {
        this.emit({ workspaceIdentity: identity, policy: this.getPolicy(identity) });
      }
    }
  }

  private emit(change: WorkspaceHookPolicyChange): void {
    for (const listener of this.listeners) listener(change);
  }
}

/** Refreshes the provider when it is folder-trust aware; any other provider is left alone. */
export async function refreshFolderTrustHookPolicy(
  provider: WorkspaceHookPolicyProvider,
): Promise<void> {
  if (provider instanceof FolderTrustWorkspaceHookPolicyProvider) await provider.refresh();
}
