/**
 * Desktop apps that run a local model runtime Orvlet has a template for.
 *
 * Orvlet never starts third-party runtimes on its own. When such a runtime ships as a macOS app,
 * Settings > Local models offers "Open <app>" so the user can start it (or find its API key) with
 * one click, and only when the app is actually installed, so the action is never a dead button.
 * The renderer names a template, never a path: the path is found again here before opening.
 */
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface LocalRuntimeApp {
  /** Provider template of the runtime the app serves. */
  readonly templateId: string;
  readonly name: string;
  readonly appPath: string;
}

interface KnownRuntimeApp {
  readonly templateId: string;
  readonly name: string;
  /** Bundle name looked up in /Applications and ~/Applications. */
  readonly bundleName: string;
}

/** Runtime apps with a template in `config/provider/orvlet-builtin.json`. */
export const KNOWN_LOCAL_RUNTIME_APPS: readonly KnownRuntimeApp[] = [
  // Model library offers "Open LM Studio" / "Open Ollama" for models in their folders (specs/orvlet-engine.md).
  { templateId: "lm-studio", name: "LM Studio", bundleName: "LM Studio.app" },
  { templateId: "ollama", name: "Ollama", bundleName: "Ollama.app" },
  { templateId: "omlx", name: "oMLX", bundleName: "oMLX.app" },
  { templateId: "atomic-chat", name: "Atomic Chat", bundleName: "Atomic Chat.app" },
  { templateId: "magnitude", name: "Magnitude", bundleName: "Magnitude.app" },
  { templateId: "llama-app", name: "Llama", bundleName: "Llama.app" },
  { templateId: "tensorfold", name: "TensorFold", bundleName: "TensorFold.app" },
  { templateId: "rapid-mlx", name: "Rapid-MLX Desktop", bundleName: "Rapid-MLX Desktop.app" },
  { templateId: "vmlx", name: "vMLX", bundleName: "vMLX.app" },
  { templateId: "unsloth", name: "Unsloth", bundleName: "Unsloth.app" },
];

export interface LocalRuntimeAppDependencies {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  /** Resolves true when `path` is an existing directory (an app bundle). */
  readonly isDirectory?: (path: string) => Promise<boolean>;
  /** Opens an app bundle with the system (macOS `open`). */
  readonly openApp?: (appPath: string) => Promise<void>;
}

async function defaultIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      return false;
    }
    throw error;
  }
}

function defaultOpenApp(appPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/open", [appPath], { timeout: 15_000 }, (error, _stdout, stderr) => {
      if (!error) return resolve();
      const detail = String(stderr ?? "").trim();
      reject(new Error(detail ? `Could not open ${appPath}: ${detail}` : `Could not open ${appPath}: ${error.message}`));
    });
  });
}

/** Lists the runtime apps installed on this Mac; empty on other platforms. */
export async function findLocalRuntimeApps(
  dependencies: LocalRuntimeAppDependencies = {},
): Promise<LocalRuntimeApp[]> {
  if ((dependencies.platform ?? process.platform) !== "darwin") return [];
  const isDirectory = dependencies.isDirectory ?? defaultIsDirectory;
  const home = dependencies.homeDir ?? homedir();
  const found = await Promise.all(
    KNOWN_LOCAL_RUNTIME_APPS.map(async (app): Promise<LocalRuntimeApp | undefined> => {
      for (const directory of ["/Applications", join(home, "Applications")]) {
        const appPath = join(directory, app.bundleName);
        if (await isDirectory(appPath)) return { templateId: app.templateId, name: app.name, appPath };
      }
      return undefined;
    }),
  );
  return found.filter((app): app is LocalRuntimeApp => app !== undefined);
}

/** Opens the installed app for a runtime template; rejects when it is not installed. */
export async function openLocalRuntimeApp(
  templateId: string,
  dependencies: LocalRuntimeAppDependencies = {},
): Promise<void> {
  const app = (await findLocalRuntimeApps(dependencies)).find((candidate) => candidate.templateId === templateId);
  if (!app) {
    const known = KNOWN_LOCAL_RUNTIME_APPS.find((candidate) => candidate.templateId === templateId);
    throw new Error(known ? `${known.name} is not installed in Applications.` : "No app is known for this runtime.");
  }
  await (dependencies.openApp ?? defaultOpenApp)(app.appPath);
}
