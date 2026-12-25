// Repository wiki on the Local Host (specs/repo-wiki.md, "Host job runner and storage").
import { ServiceChannels } from "@orvlet/shared";
import type {
  RepoWikiDocumentView,
  RepoWikiGenerateRequest,
  RepoWikiStaleView,
  RepoWikiStatusView,
  RepoWikiWorkspaceRef,
} from "@orvlet/shared/repo-wiki-host";
import { createServiceDescriptor } from "../descriptors.js";

export interface IRepoWikiService {
  /** Stored-wiki status for a local project; never walks or builds. */
  status(ref: RepoWikiWorkspaceRef): Promise<RepoWikiStatusView>;
  /** The stored wiki document, when one has been built. */
  getWiki(ref: RepoWikiWorkspaceRef): Promise<RepoWikiDocumentView>;
  /**
   * Starts a change-only build/refresh job and returns its running status. A second start for
   * a repo whose job is already running is refused (`already-running`). The request may name
   * this run's prose model and language (specs/repo-wiki.md, "Per-run model and language").
   */
  generate(request: RepoWikiGenerateRequest): Promise<RepoWikiStatusView>;
  /**
   * Read-only staleness check: walks the project and plans a refresh against the stored hashes,
   * reporting which stored pages are out of date. Builds, writes and sends nothing.
   */
  checkStale(ref: RepoWikiWorkspaceRef): Promise<RepoWikiStaleView>;
  /** Stops the running job for the repo, if any; the stored wiki is left intact. */
  cancel(ref: RepoWikiWorkspaceRef): Promise<RepoWikiStatusView>;
  /** Deletes the stored wiki; refused while a job for the repo is running. */
  deleteWiki(ref: RepoWikiWorkspaceRef): Promise<RepoWikiStatusView>;
}

export const IRepoWikiService = createServiceDescriptor<IRepoWikiService>(ServiceChannels.RepoWiki);
