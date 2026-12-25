import type { FocusedSelectionReading } from "./computerUseFocusedSelection.js";
import type { FrontmostTarget, FrontmostTypingResult } from "./computerUseFrontmostTyping.js";
// Types of the Computer Use controller (specs/computer-use.md), kept apart so the controller stays
// within the file size limit. Re-exported by computerUseController.ts.
import type {
  ComputerUseCommand,
  ComputerUseExecuteResult,
  ComputerUsePermissionKind,
  ComputerUsePreviewFrame,
  ComputerUsePreviewState,
  ComputerUseStatus,
} from "@orvlet/shared";
import type { AppshotCaptureResult } from "./computerUseAppshotCapture.js";
import type { ComputerUseHelperClient } from "./computerUseHelperClient.js";
import type { TeachOverlayPort } from "./computerUseTeach.js";

export interface ComputerUseIndicator {
  show(appName: string): void;
  hide(): void;
}

export interface ComputerUseActor {
  hostKey: string;
  sessionId: string;
  turnId?: string;
  /** Main renderer window that owns this Local Host request. */
  ownerWindowId: number;
  /** Stable workspace key supplied by the owning Host. */
  workspaceKey?: string;
}

export interface ComputerUseControllerOptions {
  platform: NodeJS.Platform;
  /** Darwin kernel major version (`os.release()`), 23 = macOS 14. */
  darwinMajorVersion: number;
  /** Null when the helper is not built or not executable. */
  helperPath: string | null;
  createHelper(executablePath: string): ComputerUseHelperClient;
  /** Process ids and bundle ids of Orvlet itself, which Computer Use must never drive. */
  hostProcessIds: readonly number[];
  hostBundleIds: readonly string[];
  indicator: ComputerUseIndicator;
  onStatusChanged(status: ComputerUseStatus): void;
  logger: { info(message: string): void; warn(message: string): void };
  /** Exact running app bundle whose macOS privacy grant must match; also present when packaged. */
  permissionOwnerPath?: string;
  idleHideMs?: number;
  /** Live preview (specs/agent-computer-browser-v153-row1371.md): route to the owning window only. */
  onPreviewFrame?(frame: ComputerUsePreviewFrame, ownerWindowId: number): void;
  onPreviewState?(state: ComputerUsePreviewState, ownerWindowId: number): void;
  /** Teach mode overlay (specs/computer-use.md, "Teach mode"); absent: highlights fail. */
  teachOverlay?: TeachOverlayPort;
  /** The screenshot-only helper for refresh frames; defaults to `createHelper`. */
  createPreviewHelper?(executablePath: string): ComputerUseHelperClient;
  previewIntervalMs?: number;
  /** How long the preview helper stays after the last refresh frame. */
  previewHelperIdleMs?: number;
  /** The helper for text recognition; defaults to `createHelper` (its own instance). */
  createTextRecognitionHelper?(executablePath: string): ComputerUseHelperClient;
  textRecognitionTimeoutMs?: number;
  textRecognitionHelperIdleMs?: number;
  now?(): number;
  /**
   * "Unhide apps when finished" (row 1885): read when a foreground run ends. Absent or true restores
   * the apps that foreground control hid; false leaves them hidden.
   */
  unhideAppsWhenFinished?(): boolean | Promise<boolean>;
  /**
   * Screen-lock refusal (specs/locked-screen-computer-use.md): injectable lock state. Production
   * feeds `setScreenLocked` from Electron `powerMonitor`; tests inject either form.
   */
  initialScreenLocked?: boolean;
  isScreenLocked?(): boolean;
}

export interface ComputerUseExecuteRequest extends ComputerUseActor {
  requestId: string;
  /** Read-only apps (row 900) sent by the Host at request time; absent from older Hosts. */
  readOnlyApps?: readonly string[];
  /** Denied apps (row 1784) sent by the Host at request time; absent from older Hosts. */
  deniedApps?: readonly string[];
  command: ComputerUseCommand;
  /** Asks the Host that sent this request to interrupt the turn (used by Stop). */
  interrupt(): void;
}

export interface ComputerUseController {
  execute(request: ComputerUseExecuteRequest): Promise<ComputerUseExecuteResult>;
  getStatus(): Promise<ComputerUseStatus>;
  requestPermission(kind: ComputerUsePermissionKind): Promise<ComputerUseStatus>;
  stop(): Promise<void>;
  /**
   * Screen locked/unlocked (specs/locked-screen-computer-use.md). Locking cancels the acting
   * request and stops the preview; unlocking never resumes cancelled work.
   */
  setScreenLocked(locked: boolean): void;
  isScreenLocked(): boolean;
  /** Whether this owning renderer window shows the expanded preview panel. */
  setPreviewWanted(ownerWindowId: number, wanted: boolean): void;
  /** Initial state is visible only to the renderer window that owns the active task. */
  getPreviewStateForWindow(ownerWindowId: number): ComputerUsePreviewState;
  /**
   * Appshots (specs/appshots.md): one screenshot of the frontmost window of another app, taken with
   * the screenshot-only helper so it never waits for or disturbs an agent action. Never prompts for
   * Screen Recording. With `includeAppText` it also reads the window's accessibility text, which is
   * the only case where Appshots touch the Accessibility permission (row 3151).
   */
  captureFrontmostWindow(options?: { includeAppText?: boolean }): Promise<AppshotCaptureResult>;
  /**
   * Chronicle (specs/chronicle-screen-memory.md): the text in an image, recognized by the
   * screenshot-only helper with Vision. Needs no permission.
   */
  /**
   * Global dictation (specs/global-transcription-hotkey.md): the app in front when a dictation
   * starts (no permission needed), and typing into it, and only it, when the dictation ends.
   */
  frontmostAppForDictation(): Promise<FrontmostTarget | null>;
  typeIntoFrontmostApp(text: string, target?: FrontmostTarget | null): Promise<FrontmostTypingResult>;
  /**
   * Selected-text AI actions (specs/selected-text-ai-actions-v153-row-1409.md): the focused
   * selection of `target`, or of the app in front; read only, never prompts.
   */
  readFocusedSelection(target?: { pid: number; appName: string }): Promise<FocusedSelectionReading>;
  /**
   * Chronicle and the demonstration recorder (specs/chronicle-screen-memory.md, "Text recognition
   * helper"): the text in an image, recognized with Vision on the separate text recognition helper.
   * Needs no permission; Stop does not end that helper.
   */
  recognizeText(image: { data: string }): Promise<string>;
  /** Demonstration recorder: record-only input metadata while the user explicitly records. */
  startDemonstrationInputCapture(): Promise<void>;
  drainDemonstrationInputCapture(): Promise<unknown>;
  stopDemonstrationInputCapture(): Promise<unknown>;
  discardDemonstrationInputCapture(): Promise<void>;
  dispose(): Promise<void>;
}
