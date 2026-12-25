// Host-owned store of repository trust decisions (specs/git-hardening.md, "Decision"): one JSON
// file in the Host's data folder, keyed by `workspaceIdentity?.trim() || workspacePath`, each
// decision bound to the digest of what the repository would run.
import { readFile } from "node:fs/promises";
import {
  gitRepositoryTrustKey,
  type GitRepositoryTrustDecisionRequest,
  type GitRepositoryTrustRequest,
  type GitRepositoryTrustView,
} from "@orvlet/shared";
import { trustTarget, type GitRepositoryTrustResolver } from "@orvlet/shared/node/hardened-git";
import { z } from "zod";
import { atomicWriteText } from "#src/fs/atomicFileUtils.js";
import { inspectGitRepositoryTrust } from "./providers/gitCommandProvider.js";

const recordSchema = z
  .object({
    workspaceIdentity: z.string().min(1),
    digest: z.string().regex(/^[a-f0-9]{64}$/u),
    decision: z.enum(["trusted", "declined"]),
    decidedAt: z.string(),
  })
  .strict();
const fileSchema = z.object({ version: z.literal(1), records: z.record(z.string(), recordSchema) });
type TrustRecord = z.infer<typeof recordSchema>;

export const GIT_REPOSITORY_TRUST_FILE = "git-repository-trust-v1.json";

export interface GitRepositoryTrustStore {
  resolver: GitRepositoryTrustResolver;
  get(request: GitRepositoryTrustRequest): Promise<GitRepositoryTrustView>;
  set(request: GitRepositoryTrustDecisionRequest): Promise<GitRepositoryTrustView>;
}

export function createGitRepositoryTrustStore(filePath: string): GitRepositoryTrustStore {
  let chain: Promise<unknown> = Promise.resolve();

  async function readAll(): Promise<Record<string, TrustRecord>> {
    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    const parsed = fileSchema.safeParse(JSON.parse(text));
    // An invalid file trusts nothing: every repository that needs trust asks again.
    return parsed.success ? parsed.data.records : {};
  }

  async function view(request: GitRepositoryTrustRequest): Promise<GitRepositoryTrustView> {
    const inspection = await inspectGitRepositoryTrust(request.workspacePath);
    // The same key a user action uses: a remote identity, else the repository's top folder.
    const target = trustTarget(request, request.workspacePath, inspection.repositoryRoot);
    const record = (await readAll())[gitRepositoryTrustKey(target)];
    return {
      ...target,
      items: inspection.items,
      digest: inspection.digest,
      decision: record && inspection.digest !== "" && record.digest === inspection.digest ? record.decision : null,
    };
  }

  return {
    resolver: async (target) => {
      const record = (await readAll())[gitRepositoryTrustKey(target)];
      return record && record.digest === target.digest ? record.decision : "undecided";
    },
    get: view,
    async set(request) {
      const run = chain.then(async () => {
        const current = await view(request);
        if (current.digest === "" || current.digest !== request.digest) {
          throw new Error("The repository's hooks or configuration changed. Review them again before deciding.");
        }
        const all = await readAll();
        const key = gitRepositoryTrustKey(current);
        all[key] = recordSchema.parse({
          workspaceIdentity: key,
          digest: request.digest,
          decision: request.decision,
          decidedAt: new Date().toISOString(),
        });
        await atomicWriteText(filePath, `${JSON.stringify({ version: 1, records: all }, null, 2)}\n`);
        return { ...current, decision: request.decision };
      });
      chain = run.catch(() => undefined);
      return await run;
    },
  };
}
