import type { GitBatchPlan, GitBatchResult, GitBatchRun, GitBatchTarget } from "@orvlet/shared";

/** Each request runs on exactly one repository's owning Host. */
export interface IGitBatchService {
  inspectBatchRepository(target: GitBatchTarget): Promise<GitBatchPlan>;
  runBatchRepository(request: GitBatchRun): Promise<GitBatchResult>;
}
