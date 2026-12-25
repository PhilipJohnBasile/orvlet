/**
 * Contract for Electron Main's single-owner acceleration component manager
 * (specs/acceleration-component-provenance-row3250.md).
 */
import type {
  AccelerationComponentCatalogEntry,
  AccelerationComponentHealthCheck,
  AccelerationComponentInstallPreview,
  AccelerationComponentRelease,
  AccelerationComponentsStatus,
  AccelerationTargetModelSummary,
} from "@orvlet/shared/acceleration-components";

export interface AccelerationArtifactFetchResult {
  /** Raw bytes of the verified component payload / manifest. */
  readonly payloadBytes: Uint8Array;
  /** Optional extra files to place inside the component directory (relative paths only). */
  readonly extraFiles?: Readonly<Record<string, Uint8Array>>;
}

export interface AccelerationComponentManagerDependencies {
  /** `<data>/acceleration-components`. */
  readonly root: string;
  readonly logger: { info(message: string): void; warn(message: string): void };
  readonly isOffline?: () => boolean;
  readonly freeBytes?: (path: string) => Promise<number | undefined>;
  readonly installedModels?: () => Promise<readonly AccelerationTargetModelSummary[] | undefined>;
  readonly loadedModelId?: () => Promise<string | undefined>;
  /** Exact runtime admission adapter. Omitted for discovery surfaces using native Engine controls. */
  readonly applySelection?: (componentId: string, targetModelId: string | undefined, selected: boolean) => Promise<void>;
  readonly onStatus?: (status: AccelerationComponentsStatus) => void;
  /** Injectable artifact fetcher (used with local fixtures in tests; production defaults to bounded HTTPS GET). */
  readonly fetchArtifact?: (
    entry: AccelerationComponentCatalogEntry,
    release: AccelerationComponentRelease,
    signal: AbortSignal,
  ) => Promise<AccelerationArtifactFetchResult>;
  /** Override host platform/arch in tests. */
  readonly platform?: string;
  readonly arch?: string;
  /** Override catalog in tests. */
  readonly catalog?: readonly AccelerationComponentCatalogEntry[];
  /** Tests only: inject fault after writing removalPending to verify crash-safe retry. */
  readonly afterRemovalPendingWritten?: () => Promise<void>;
}

export interface AccelerationComponentManager {
  start(): Promise<void>;
  status(): Promise<AccelerationComponentsStatus>;
  recordConsent(request: unknown): Promise<AccelerationComponentsStatus>;
  setChannel(request: unknown): Promise<AccelerationComponentsStatus>;
  preview(request: unknown): Promise<AccelerationComponentInstallPreview>;
  install(request: unknown): Promise<AccelerationComponentsStatus>;
  select(request: unknown): Promise<AccelerationComponentsStatus>;
  rollback(request: unknown): Promise<AccelerationComponentsStatus>;
  remove(request: unknown): Promise<AccelerationComponentsStatus>;
  inspectHealth(request: unknown): Promise<AccelerationComponentHealthCheck>;
  dispose(): Promise<void>;
}
