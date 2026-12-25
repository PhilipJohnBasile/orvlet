/**
 * The manager's dependencies and commands (specs/managed-engine-installs-row-1631.md). Requests
 * are `unknown` because they arrive over IPC; the manager validates each before it runs.
 */
import type {
  ManagedEngineHealthCheck,
  ManagedEngineInstallPreview,
  ManagedEngineRecipe,
  ManagedEnginesStatus,
} from "@orvlet/shared/managed-engine-installs";
import type { IsExecutable, ManagedEngineTools } from "./managedEngineInstaller.js";
import type { SpawnProcess } from "./managedEngineProcess.js";

export interface ManagedEngineManagerDependencies {
  /** `<data>/engines`. */
  readonly root: string;
  /** Tests only: disposable metadata roots; never accepted over IPC. */
  readonly externalLocations?: {readonly brewPaths?:readonly string[];readonly appsRoot?:string;readonly pythonRoots?:readonly [string,"shared-python"|"development"|"uv-tool",string?][]};
  readonly logger: { info(message: string): void; warn(message: string): void };
  /** The user's environment (the login shell's over Main's own); `fresh` for Preview and Install. */
  readonly readEnvironment?: (request?: { fresh: boolean }) => Promise<NodeJS.ProcessEnv>;
  readonly isOffline?: () => boolean;
  /** Free bytes on the volume of a path; undefined when unknown. */
  readonly freeBytes?: (path: string) => Promise<number | undefined>;
  /** Main's open dialog for one `.gguf` file; undefined when the user cancelled. */
  readonly chooseModelFile?: (engine?: ManagedEngineRecipe["engine"]) => Promise<string | undefined>;
  readonly modelLibraryRoots?: () => Promise<readonly string[]>;
  readonly onStatus?: (status: ManagedEnginesStatus) => void;
  /** Opens a loopback URL of a running managed engine in the user's browser (Electron `shell.openExternal`). */
  readonly openExternal?: (url: string) => Promise<void>;
  /** Opens a local file in its default app (Electron `shell.openPath`); resolves with an error text or "". */
  readonly openPath?: (path: string) => Promise<string>;
  /** The active developer folder (`xcode-select -p`), or undefined without Xcode or the Command Line Tools. */
  readonly developerDir?: () => Promise<string | undefined>;
  readonly isExecutable?: IsExecutable;
  readonly spawnProcess?: SpawnProcess;
  readonly fetchImpl?: typeof fetch;
  /** Tests only: fail the post-record marker deletion to reproduce interrupted finalization. */
  readonly removeIncompleteMarker?: (path: string) => Promise<void>;
  readonly portAnswers?: (host: string, port: number) => Promise<boolean>;
  /** Tests only: override loopback listener ownership checks when spawning stubbed processes. */
  readonly ownsListener?: (port: number, pid: number | undefined) => Promise<boolean>;
  /** Tests only: a local fixture repository instead of the recipe's URL, other ports, shorter waits. */
  readonly sourceUrlFor?: (recipe: ManagedEngineRecipe) => string;
  readonly portFor?: (recipe: ManagedEngineRecipe) => number;
  readonly readyTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  /** Tests only: a fixture catalog instead of the checked-in one. */
  readonly recipes?: readonly ManagedEngineRecipe[];
  /** Tests only: tool paths instead of a lookup. */
  readonly tools?: ManagedEngineTools;
}

export interface ManagedEngineLaunchProcess {
  readonly pid: number;
  signal(signal: "SIGTERM" | "SIGKILL"): boolean;
  onExit(listener: () => void): void;
}

export interface ManagedEngineManager {
  /** Installation admission only; the caller retains process and signalling ownership. */
  launchEnrolledEngine(argv: readonly string[], spawn: (argv: readonly string[]) => ManagedEngineLaunchProcess): Promise<ManagedEngineLaunchProcess>;
  enrolledCommandUnavailableReason(argv: readonly string[]): Promise<string | undefined>;
  /** Removes incomplete builds left by a killed Main. Call once before use. */
  start(): Promise<void>;
  status(): Promise<ManagedEnginesStatus>;
  refreshExternal():Promise<ManagedEnginesStatus>;
  previewExternal(request:unknown):Promise<import("@orvlet/shared/managed-engine-installs").ExternalEnginePreview>;
  updateExternal(request:unknown):Promise<ManagedEnginesStatus>;
  checkForUpdates(): Promise<ManagedEnginesStatus>;
  setReleaseChannel(request: unknown): Promise<ManagedEnginesStatus>;
  resolveLatest(request: unknown): Promise<ManagedEnginesStatus>;
  preview(request: unknown): Promise<ManagedEngineInstallPreview>;
  /** Install or Update to a resolved official or historical revision; resolves when the build is recorded. */
  install(request: unknown): Promise<ManagedEnginesStatus>;
  cancel(request: unknown): Promise<ManagedEnginesStatus>;
  remove(request: unknown): Promise<ManagedEnginesStatus>;
  rollback(request: unknown): Promise<ManagedEnginesStatus>;
  chooseModel(request: unknown): Promise<ManagedEnginesStatus>;
  startEngine(request: unknown): Promise<ManagedEnginesStatus>;
  stopEngine(request: unknown): Promise<ManagedEnginesStatus>;
  /** Opens the running engine's own web UI; refused unless Orvlet's build is running. */
  openWebUi(request: unknown): Promise<{ url: string }>;
  /** Opens the last failed install's full log file; refused when there is none. */
  openLog(request: unknown): Promise<void>;
  /** Sets and persists the active local inference engine target (orvlet-engine or an installed managed engine). */
  setActive(request: unknown): Promise<ManagedEnginesStatus>;
  /** Explicit on-demand executable integrity and loopback health/version probe. */
  inspectHealth(request: unknown): Promise<ManagedEngineHealthCheck>;
  dispose(): Promise<void>;
}
