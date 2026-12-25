import { ServiceChannels, type ReadWorkspaceTextFileResult, type WriteWorkspaceTextFileResult } from "@orvlet/shared";
import type { ArtifactCdnCandidate, ArtifactKind } from "@orvlet/shared/artifacts";
import type {
  DesignSystemImportReport,
  DesignSystemSelection,
  DesignSystemSummary,
  DesignSystemVersionRecord,
} from "@orvlet/shared/design-systems";
import type { AudioStudioRequest, AudioStudioResponse } from "@orvlet/shared/audio-studio";
import type { MovieEdit } from "@orvlet/shared/movie-project-edits";
import type { MovieDetail, MovieExportReport, MovieSummary } from "@orvlet/shared/movie-project-timeline";
import type {
  MotionExportResult,
  MotionOperation,
  MotionState,
  MotionSummary,
} from "@orvlet/shared/motion";
import type {
  LiveArtifactCapability,
  LiveArtifactDecision,
  LiveArtifactRecord,
  LiveArtifactStateOperation,
  LiveArtifactStateResult,
} from "@orvlet/shared/live-artifacts";
import type { DesignShareComment, DesignShareRoomView } from "./designShareServer.js";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * Artifact version store on the host that owns the workspace (specs/artifacts.md). The renderer
 * reaches it through the workspace's own services, so a remote workspace keeps its versions on the
 * remote host and the renderer never reads a remote path directly.
 */

export interface ArtifactVersionSummary {
  hash: string;
  createdAt: number;
  source: "capture" | "restore";
  entryBytes: number;
  fileCount: number;
}

export interface ArtifactSummary {
  artifactId: string;
  /** Origin scope for the sandbox (`[A-Za-z0-9_-]{1,128}` task id, or a hash of it). */
  taskKey: string;
  path: string;
  kind: ArtifactKind;
  title: string;
  starred: boolean;
  createdAt: number;
  updatedAt: number;
  latestVersionHash: string;
  versionCount: number;
  hasThumbnail: boolean;
  approvedCdnUrls: string[];
  cdnCandidates: ArtifactCdnCandidate[];
}

export interface ArtifactVersionFile {
  path: string;
  mediaType: string;
  dataBase64: string;
}

export interface ArtifactVersionContent {
  artifactId: string;
  versionHash: string;
  entry: string;
  files: ArtifactVersionFile[];
  /**
   * The version is stored encrypted, or the store encrypts artifacts now (specs/encrypted-storage.md,
   * "Artifact and review encryption"): the pane mounts it in memory only. Absent on older hosts.
   */
  encryptedAtRest?: boolean;
}

export type ArtifactVersionReadRequest = ArtifactScope & { artifactId: string; versionHash: string; fileMount?: boolean; allowLive?: boolean };
/** Arrays keep payload buffers on the existing RPC binary path instead of its object JSON fallback. */
export type ArtifactVersionBinaryContent = [
  metadata: Omit<ArtifactVersionContent, "files"> & { fileTicket?: string },
  files: Array<[path: string, mediaType: string, data: Uint8Array]>,
];

export interface ArtifactScope {
  taskId: string;
}

export interface DesignSystemScope extends ArtifactScope {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface IArtifactService {
  prepareSceneExport?(params: import("@orvlet/shared/editable-scene").PrepareSceneExport): Promise<import("@orvlet/shared/editable-scene").PrepareSceneExport & { path: string; data: string }>;
  /** User choice on the interactive design canvas; refuses stale or different-owner versions. */
  prepareDesignImplementation?(
    params: import("@orvlet/shared/design-canvas").PrepareDesignImplementation,
  ): Promise<import("@orvlet/shared/design-canvas").DesignImplementationSelection>;
  /** Reads the file (and contained relative assets) and stores a version; unchanged content dedupes. */
  captureVersion(params: ArtifactScope & { path: string }): Promise<{
    artifact: ArtifactSummary;
    version: ArtifactVersionSummary;
    created: boolean;
  }>;
  listArtifacts(params: ArtifactScope): Promise<ArtifactSummary[]>;
  /**
   * Design canvas (specs/design-canvas.md): creates a starter prototype or slide deck under
   * `<workspacePath>/design/` (never overwriting) and captures it. Optional for older hosts.
   */
  createDesignDocument?(
    params: ArtifactScope & {
      workspacePath: string;
      workspaceIdentity?: string;
      kind: "prototype" | "slides" | "scene";
      /** `"draft"` keeps the file outside the project until saved (specs/design-canvas.md, "Drafts"); default `"project"`. */
      location?: "project" | "draft";
    },
  ): Promise<{
    artifact: ArtifactSummary;
    version: ArtifactVersionSummary;
    created: boolean;
    path: string;
  }>;
  /** Edit only an existing HTML draft captured by this task. The host supplies the root. */
  readDesignDraft?(params: DesignSystemScope & { path: string }): Promise<ReadWorkspaceTextFileResult>;
  writeDesignDraft?(params: DesignSystemScope & {
    path: string;
    expectedSha256: string;
    content: string;
  }): Promise<WriteWorkspaceTextFileResult>;
  /** Copies a draft design into `<workspacePath>/design/` (never overwriting, never deleting the draft) and captures the copy. */
  saveDesignDraft?(
    params: ArtifactScope & { workspacePath: string; workspaceIdentity?: string; path: string },
  ): Promise<{
    artifact: ArtifactSummary;
    version: ArtifactVersionSummary;
    created: boolean;
    path: string;
  }>;
  /**
   * Keeps an inline chart or diagram (specs/artifacts.md, "Keeping an inline visual"): writes the
   * SVG or HTML under `<workspace>/artifacts/` (never overwriting) and captures it as version 1.
   * Optional for older hosts.
   */
  createVisualArtifact?(
    params: ArtifactScope & {
      workspacePath: string;
      workspaceIdentity?: string;
      title: string;
      format: "svg" | "html";
      content: string;
    },
  ): Promise<{
    artifact: ArtifactSummary;
    version: ArtifactVersionSummary;
    created: boolean;
    path: string;
  }>;
  // Design systems (specs/design-systems.md); optional for older hosts.
  importDesignSystem?(params: DesignSystemScope & { archivePath: string }): Promise<DesignSystemImportReport>;
  listDesignSystems?(params: DesignSystemScope): Promise<DesignSystemSummary[]>;
  /** Candidate theme files of the workspace for "Create from codebase" (row 2893): bounded and contained. */
  scanDesignSystemSources?(params: DesignSystemScope): Promise<{ files: Array<{ path: string; content: string }>; findings?: import("@orvlet/shared/design-system-extract").DesignSourceFinding[]; warnings: string[] }>;
  /** Publishes reviewed tokens (with their sources) as a package and a version through the ordinary import. */
  publishCodebaseDesignSystem?(
    params: DesignSystemScope & {
      name?: string;
      systemId?: string;
      version?: string;
      tokens: Array<{ name: string; value: string; source?: { path: string; line: number } }>;
      /** Component stylesheets and layout patterns inferred from the workspace (row 2893). */
      components?: Array<{ name: string; css: string }>;
      /** Remember the published version as the workspace default for new designs. */
      default?: boolean;
    },
  ): Promise<{ report: DesignSystemImportReport; record: DesignSystemVersionRecord; created: boolean; specimenPath?: string }>;
  /** The published system applied to new designs; null when none is set (row 2893). */
  getDefaultDesignSystem?(params: DesignSystemScope): Promise<{ systemId: string; version: string } | null>;
  setDefaultDesignSystem?(params: DesignSystemScope & { systemId: string; version: string }): Promise<{ systemId: string; version: string }>;
  /** Applies chat-proposed token values as a new immutable version of an existing system (row 2893, Remix). */
  remixDesignSystemVersion?(
    params: DesignSystemScope & { systemId: string; version?: string; changes: Record<string, string>; author?: string },
  ): Promise<{ record: DesignSystemVersionRecord; created: boolean }>;
  // Design sharing (specs/design-mode.md, row 2897); optional for older hosts.
  /** Writes the folder-shaped bundle (index.html, share.json, revisions.json, README.txt). */
  writeDesignShareBundle?(
    params: DesignSystemScope & {
      designPath: string;
      access: "view" | "comment" | "edit";
      author?: string;
      people?: Array<{ name: string; access: "view" | "comment" | "edit" }>;
    },
  ): Promise<{ folder: string; files: string[]; record: { design: string; access: "view" | "comment" | "edit"; author: string; createdAt: string; updatedAt: string; people: Array<{ name: string; access: "view" | "comment" | "edit" }>; revisions: Array<{ at: string; author: string; kind: string; sha256: string }> } }>;
  readDesignShareBundle?(params: DesignSystemScope & { designPath: string }): Promise<{ record: unknown; folder: string }>;
  /** Starts the opt-in LAN listener; one room per design. The app must be open for the link to work. */
  startDesignShare?(
    params: DesignSystemScope & {
      designPath: string;
      access: "view" | "comment" | "edit";
      author?: string;
      people: Array<{ name: string; access: "view" | "comment" | "edit" }>;
    },
  ): Promise<DesignShareRoomView & { thread: DesignShareComment[]; folder?: string }>;
  designShareState?(params: DesignSystemScope & { shareId: string }): Promise<DesignShareRoomView & { thread: DesignShareComment[] }>;
  designSharePost?(params: DesignSystemScope & { shareId: string; author?: string; text: string }): Promise<{ ok: boolean }>;
  designShareStop?(params: DesignSystemScope & { shareId: string }): Promise<{ ok: boolean }>;
  createDesignSystemVersion?(
    params: DesignSystemScope & { systemId: string; version?: string; selection: DesignSystemSelection },
  ): Promise<{ record: DesignSystemVersionRecord; created: boolean }>;
  /** Links the version into an HTML artifact and captures it; an unchanged page captures nothing new. */
  applyDesignSystem?(
    params: DesignSystemScope & { artifactPath: string; systemId: string; version: string },
  ): Promise<{ artifact: ArtifactSummary; version: ArtifactVersionSummary; created: boolean; path: string; changed: boolean }>;
  // Editable motion (specs/editable-motion.md); optional for older hosts.
  createMotion?(
    params: DesignSystemScope & {
      requestId: string;
      /** A motion document, or a frozen chart snapshot (not both). */
      document?: unknown;
      snapshot?: unknown;
      snapshotOptions?: { width?: number; height?: number; fps?: 10 | 12 | 15 | 24 | 25 | 30 };
      /** Base64 PNG data for each asset the document declares. */
      assets?: Record<string, string>;
    },
  ): Promise<MotionState>;
  readMotion?(params: DesignSystemScope & { docId: string; versionHash?: string }): Promise<MotionState>;
  listMotion?(params: DesignSystemScope): Promise<MotionSummary[]>;
  /** Scoped, validated operations against `baseVersionHash`; a stale base is refused unless `rebase` is clean. */
  editMotion?(
    params: DesignSystemScope & {
      docId: string;
      baseVersionHash: string;
      operations: MotionOperation[];
      rebase?: boolean;
      assets?: Record<string, string>;
    },
  ): Promise<MotionState>;
  undoMotion?(params: DesignSystemScope & { docId: string; expectedHeadHash: string }): Promise<MotionState>;
  redoMotion?(params: DesignSystemScope & { docId: string; expectedHeadHash: string }): Promise<MotionState>;
  readMotionAsset?(params: DesignSystemScope & { docId: string; assetId: string }): Promise<{ dataBase64: string }>;
  /** Exports exactly that stored version to `destinationPath` (an absolute, not yet existing .mp4). */
  exportMotion?(
    params: DesignSystemScope & {
      docId: string;
      versionHash: string;
      destinationPath: string;
      acceptDisclosures?: boolean;
      jobId?: string;
    },
  ): Promise<MotionExportResult>;
  cancelMotionExport?(params: DesignSystemScope & { docId: string; jobId?: string }): Promise<{ cancelled: boolean }>;
  // Movie projects (specs/movie-projects.md); optional for older hosts.
  listMovieProjects?(params: DesignSystemScope): Promise<MovieSummary[]>;
  createMovieProject?(params: DesignSystemScope & { title: string; output?: { width: number; height: number; fps: number } }): Promise<MovieDetail>;
  readMovieProject?(params: DesignSystemScope & { movieId: string }): Promise<MovieDetail>;
  editMovieProject?(params: DesignSystemScope & { movieId: string; expectedRev: number; edit: MovieEdit }): Promise<MovieDetail>;
  runMovieOperation?(
    params: DesignSystemScope & {
      movieId: string;
      operation:
        | { type: "import"; shotId: string; sourcePath: string }
        | { type: "generate"; shotId: string; routeId: string; seed?: number; jobId?: string }
        | { type: "narrate"; shotId: string; text: string; voice?: string; model?: "apple-speech" | "qwen3-tts-1.7b"; jobId?: string }
        | { type: "addReference"; sourcePath: string; name?: string; kind?: "character" | "place" | "style" | "other" }
        | { type: "setSoundtrack"; sourcePath: string };
    },
  ): Promise<{ detail: MovieDetail; outcome?: { ok: boolean; reason?: string; cancelled?: boolean } }>;
  exportMovieProject?(params: DesignSystemScope & { movieId: string; gapPolicy?: "refuse" | "black"; jobId?: string }): Promise<MovieExportReport>;
  /** Stops the named generation, narration or export (every running one of the movie without `jobId`); stored work is untouched. */
  cancelMovieOperation?(params: DesignSystemScope & { movieId: string; jobId?: string }): Promise<{ cancelled: boolean; jobs: number }>;
  // Audio studio: songs, audio projects and dubs (specs/audio-studio.md); optional for older hosts.
  // The request is validated by the Host (`audioStudioRequestSchema`).
  audioStudio?(params: DesignSystemScope & { request: AudioStudioRequest }): Promise<AudioStudioResponse>;
  // Game playtest-and-repair loop (specs/game-engine-playtest-loop.md, "In the app"); optional for older hosts.
  // The request is validated by the Host (`gamePlaytestRequestSchema`).
  gamePlaytest?(
    params: DesignSystemScope & { request: import("@orvlet/shared/game-playtest-service").GamePlaytestRequest },
  ): Promise<import("@orvlet/shared/game-playtest-service").GamePlaytestResponse>;
  // Game engine mode (specs/game-engine-mode.md); optional for older hosts. The Host validates
  // every field with `gameEngineRequestSchema`.
  gameEngine?(
    params: DesignSystemScope & { request: import("@orvlet/shared/game-engine-mode").GameEngineRequest },
  ): Promise<import("@orvlet/shared/game-engine-mode").GameEngineResponse>;
  listVersions(params: ArtifactScope & { artifactId: string }): Promise<ArtifactVersionSummary[]>;
  readVersion(
    params: ArtifactVersionReadRequest & { encoding: "binary-v1" },
  ): Promise<ArtifactVersionContent | ArtifactVersionBinaryContent>;
  readVersion(
    params: ArtifactVersionReadRequest,
  ): Promise<ArtifactVersionContent>;
  /** Writes that version's files back under the artifact's directory and records a restore entry. */
  restoreVersion(params: ArtifactScope & { artifactId: string; versionHash: string }): Promise<{
    artifact: ArtifactSummary;
    version: ArtifactVersionSummary;
  }>;
  setStarred(
    params: ArtifactScope & { artifactId: string; starred: boolean },
  ): Promise<ArtifactSummary>;
  setThumbnail(params: ArtifactScope & { artifactId: string; pngBase64: string }): Promise<void>;
  readThumbnail(params: ArtifactScope & { artifactId: string }): Promise<{ pngBase64: string | null }>;
  /** Exact CDN URLs with Subresource Integrity the user approved for this artifact; off by default. */
  setApprovedCdnUrls(
    params: ArtifactScope & { artifactId: string; urls: string[] },
  ): Promise<ArtifactSummary>;

  // Live artifacts (specs/live-artifacts.md): decisions, tool rules, budget and state per artifact.
  readLiveArtifact(params: ArtifactScope & { artifactId: string }): Promise<LiveArtifactRecord>;
  /** The user's decision for one capability; null returns it to "not decided". */
  setLiveArtifactDecision(
    params: ArtifactScope & {
      artifactId: string;
      capability: LiveArtifactCapability;
      decision: LiveArtifactDecision | null;
      /** For `tools` allowed: the tools the page declared in the prompt the user answered. */
      tools?: string[];
    },
  ): Promise<LiveArtifactRecord>;
  /** "Always allow for this page" for one declared tool. */
  setLiveArtifactToolRule(
    params: ArtifactScope & { artifactId: string; toolName: string; alwaysAllow: boolean },
  ): Promise<LiveArtifactRecord>;
  /** Reserves an estimate against the budget; refused (ok: false) when it does not fit. */
  reserveLiveArtifactModelTokens(
    params: ArtifactScope & { artifactId: string; tokens: number },
  ): Promise<{ ok: boolean; record: LiveArtifactRecord }>;
  /** Replaces a reservation with the tokens the request really used. */
  settleLiveArtifactModelTokens(
    params: ArtifactScope & { artifactId: string; reservedTokens: number; usedTokens: number },
  ): Promise<LiveArtifactRecord>;
  resetLiveArtifactModelUsage(
    params: ArtifactScope & { artifactId: string },
  ): Promise<LiveArtifactRecord>;
  /** One state operation; a refused write changes nothing. */
  liveArtifactState(
    params: ArtifactScope & { artifactId: string; operation: LiveArtifactStateOperation },
  ): Promise<LiveArtifactStateResult>;
}

export const IArtifactService = createServiceDescriptor<IArtifactService>(
  ServiceChannels.Artifacts,
);
