import type { BrowserWindow, NativeImage } from "electron";
import type { Locale } from "@orvlet/shared";

interface ArchitectureMismatch {
  /** The current operating binary architecture, for example x64. */
  binaryArch: string;
  /** Recommended native architecture to install; the current translated run only returns arm64. */
  nativeArch: string;
}

interface DetectArchitectureMismatchOptions {
  platform?: NodeJS.Platform;
  binaryArch?: string;
  /**
   * Electron's app.runningUnderARM64Translation:
   * true when an x64/x86 package runs translated on arm64 hardware
   * (macOS on Rosetta). This is the typical "fake architecture" scenario.
   */
  runningUnderARM64Translation?: boolean;
}

/**
 * Determine whether the current process is running under the "Error Architecture".
 *
 * That is why runningUnderARM64Translation does not directly compare process.arch and os.arch():
 * When Node on Apple Silicon runs as x64 when packaged, os.arch() will also return "x64" (because Rosetta translates transparently,
 * so a simple comparison of the two cannot find the difference. The translation flag is the only reliable sign.
 */
function detectArchitectureMismatch(
  options: DetectArchitectureMismatchOptions = {},
): ArchitectureMismatch | null {
  const platform = options.platform ?? process.platform;
  const binaryArch = options.binaryArch ?? process.arch;
  const translated = options.runningUnderARM64Translation ?? false;

  if (!translated) {
    return null;
  }
  // Only macOS runs x64 builds under ARM64 translation (Rosetta).
  if (platform !== "darwin") {
    return null;
  }

  return { binaryArch, nativeArch: "arm64" };
}

function resolveArchitectureDownloadUrl(
  _locale: Locale,
): string {
  return "https://github.com/PhilipJohnBasile/orvlet/releases";
}

interface ArchitectureMismatchDialogText {
  title: string;
  message: string;
  detail: string;
  downloadButton: string;
  dismissButton: string;
}

function formatArchitectureMismatchDialogText(
  mismatch: ArchitectureMismatch,
  _locale: Locale,
): ArchitectureMismatchDialogText {
  return {
    title: "Architecture Mismatch",
    message: "The installed build does not match your machine",
    detail:
      `You are running the ${mismatch.binaryArch} build, but this machine is ${mismatch.nativeArch}. ` +
      `It is currently running through system translation, which is slower and less power-efficient.\n\n` +
      `Please download and install the native ${mismatch.nativeArch} build for the best performance.`,
    downloadButton: "Download",
    dismissButton: "Not now",
  };
}

interface ArchitectureGuardLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

/**
 * On startup, check whether the binary architecture matches the host machine.
 * If running under translation (e.g. x64 on ARM64), prompt the user to download the native build.
 * Non-blocking: displaying the dialog does not block the main interface from loading.
 */
export async function maybeWarnArchitectureMismatch(options: {
  locale: Locale;
  logger: ArchitectureGuardLogger;
  parentWindow?: BrowserWindow | null;
  icon?: NativeImage;
}): Promise<void> {
  const { app, dialog, shell } = await import("electron");

  const mismatch = detectArchitectureMismatch({
    runningUnderARM64Translation: app.runningUnderARM64Translation,
  });
  if (!mismatch) {
    return;
  }

  options.logger.warn(
    `[architecture] Architecture mismatch detected: running ${mismatch.binaryArch}, host is ${mismatch.nativeArch} (running under translation)`,
  );

  const text = formatArchitectureMismatchDialogText(mismatch, options.locale);
  const dialogOptions = {
    type: "warning" as const,
    buttons: [text.downloadButton, text.dismissButton],
    defaultId: 0,
    cancelId: 1,
    title: text.title,
    message: text.message,
    detail: text.detail,
    ...(options.icon && !options.icon.isEmpty() ? { icon: options.icon } : {}),
  };

  const { response } =
    options.parentWindow && !options.parentWindow.isDestroyed()
      ? await dialog.showMessageBox(options.parentWindow, dialogOptions)
      : await dialog.showMessageBox(dialogOptions);

  if (response === 0) {
    const url = resolveArchitectureDownloadUrl(options.locale);
    options.logger.info(`[architecture] User selected download: ${url}`);
    await shell.openExternal(url);
  }
}
