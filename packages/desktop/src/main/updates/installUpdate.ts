// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Install & Restart (specs/manual-in-app-updates.md, "Install and restart journey"): after the user
// clicks it on a verified download, mount the disk image read-only, copy the app over the installed
// bundle with a rollback, store the result durably and relaunch. Electron-free: every side effect is a
// port, so the same code runs against real files in tests and against Electron in Main.
import { execFile } from "node:child_process";
import { access, constants, readdir, rename, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  appendLog,
  beginStep,
  failStep,
  finishStep,
  journeyResult,
  startInstallJourney,
  type InstallJourney,
  type InstallResult,
  type InstallResultStore,
  type InstallStep,
} from "./installJourney.js";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface InstallPorts {
  /** Runs a program with an argument array (no shell). */
  run(file: string, args: string[]): Promise<CommandResult>;
  /** Starts the replaced app and quits this one. Resolves once the restart is arranged. */
  relaunch(targetApp: string): Promise<void>;
  now(): Date;
}

export interface InstallRequest {
  /** The private, already verified copy of the disk image. */
  imagePath: string;
  /** The installed bundle to replace (`.../Orvlet.app`). */
  targetApp: string;
  /** A private empty folder for the mount point and the staged copy. */
  workDirectory: string;
  fromVersion: string;
  toVersion: string;
  ports: InstallPorts;
  store: InstallResultStore;
  /** Called with every journey state, for the installer window. */
  publish: (journey: InstallJourney) => void;
}

class InstallFailure extends Error {
  constructor(
    readonly step: InstallStep,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Removes a directory tree with `/bin/rm`. Inside Electron, fs treats `*.asar` files as archives and cannot delete them,
 * so removing an app bundle (whose Resources hold app.asar) with fs.rm leaves it half removed; toggling `process.noAsar`
 * instead would break the running app's own lazy reads from its asar. A child process sees plain files.
 */
async function removeTree(path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile("/bin/rm", ["-rf", "--", path], (error) => (error ? reject(error) : resolve()));
  });
}

const clip = (text: string) => text.trim().split(/\r?\n/u).slice(-3).join(" ").slice(0, 300);

/** Runs the journey to the end and returns its result; a failure is a result, never a throw. */
export async function runInstall(request: InstallRequest): Promise<InstallResult> {
  const { ports } = request;
  let journey = startInstallJourney(request.fromVersion, request.toVersion);
  const emit = (next: InstallJourney) => {
    journey = next;
    request.publish(journey);
  };
  const log = (line: string) => emit(appendLog(journey, line));
  const mountPoint = join(request.workDirectory, "volume");
  const staged = `${request.targetApp}.orvlet-new`;
  const previous = `${request.targetApp}.orvlet-old`;
  let mounted = false;
  let current: InstallStep = "verify";
  const step = async <T>(name: InstallStep, work: () => Promise<T>): Promise<T> => {
    current = name;
    emit(beginStep(journey, name));
    try {
      const value = await work();
      emit(finishStep(journey, name));
      return value;
    } catch (error) {
      throw error instanceof InstallFailure ? error : new InstallFailure(name, error instanceof Error ? error.message : String(error));
    }
  };
  request.publish(journey);

  try {
    await step("verify", async () => {
      await access(request.imagePath, constants.R_OK).catch(() => {
        throw new InstallFailure("verify", "The downloaded update is missing. Download it again.");
      });
      log("The download was verified against the signed release feed.");
    });

    const source = await step("prepare", async () => {
      await removeTree(request.workDirectory);
      await mkdir(mountPoint, { recursive: true });
      const attached = await ports.run("/usr/bin/hdiutil", ["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mountPoint, request.imagePath]);
      if (attached.code !== 0) throw new InstallFailure("prepare", `The disk image could not be opened: ${clip(attached.stderr || attached.stdout)}`);
      mounted = true;
      log("Mounted the disk image read-only.");
      const apps = (await readdir(mountPoint)).filter((name) => name.endsWith(".app"));
      if (apps.length !== 1) throw new InstallFailure("prepare", apps.length === 0 ? "The disk image does not contain an app." : "The disk image contains more than one app.");
      log(`Found ${apps[0]}.`);
      return join(mountPoint, apps[0]!);
    });

    await step("replace", async () => {
      const parent = join(request.targetApp, "..");
      await access(parent, constants.W_OK).catch(() => {
        throw new InstallFailure("replace", `Orvlet cannot write to ${parent}. Install the update by opening the disk image instead.`);
      });
      await removeTree(staged);
      await removeTree(previous);
      const copied = await ports.run("/usr/bin/ditto", [source, staged]);
      if (copied.code !== 0) {
        await removeTree(staged);
        throw new InstallFailure("replace", `Copying the new app failed: ${clip(copied.stderr || copied.stdout)}`);
      }
      log("Copied the new app next to the installed one.");
      await rename(request.targetApp, previous);
      try {
        await rename(staged, request.targetApp);
      } catch (error) {
        // Put the old app back: the user is never left without one.
        await rename(previous, request.targetApp).catch(() => undefined);
        await removeTree(staged);
        throw new InstallFailure("replace", `Swapping the app failed, the old app was kept: ${error instanceof Error ? error.message : String(error)}`);
      }
      log("Swapped in the new app; the old one is removed after the restart.");
    });

    // The result is stored before the restart so the new process reports it exactly once.
    const success = journeyResult({ ...journey, steps: { ...journey.steps, relaunch: "done" } }, ports.now().toISOString());
    await step("relaunch", async () => {
      if (success) await request.store.save(success);
      await ports.relaunch(request.targetApp);
      log("Restarting Orvlet.");
    });
    // The old bundle is removed by the new process at its next start (removeSupersededApp): this process may still
    // load resources from it until it exits.
    return success ?? { status: "success", fromVersion: request.fromVersion, toVersion: request.toVersion, finishedAt: ports.now().toISOString() };
  } catch (error) {
    const failure = error instanceof InstallFailure ? error : new InstallFailure(current, error instanceof Error ? error.message : String(error));
    emit(failStep(journey, failure.step, failure.message));
    const result = journeyResult(journey, ports.now().toISOString()) as InstallResult;
    // The app is still running after an earlier failure, so the installer shows it live. Only a failed restart
    // is stored: the process that comes back (or the next start) reports it with Try again.
    if (failure.step === "relaunch") await request.store.save(result).catch(() => undefined);
    return result;
  } finally {
    if (mounted) await ports.run("/usr/bin/hdiutil", ["detach", "-force", mountPoint]).catch(() => undefined);
    await removeTree(request.workDirectory).catch(() => undefined);
  }
}

/**
 * Called at startup by the new app: removes the bundle the last install set aside. The process that installed the
 * update may still be exiting from it, so a failed removal is retried a few times. Never throws.
 */
export async function removeSupersededApp(targetApp: string, options: { attempts?: number; delayMs?: number } = {}): Promise<void> {
  const attempts = options.attempts ?? 6;
  const delayMs = options.delayMs ?? 3_000;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const failed = await Promise.all(
      [`${targetApp}.orvlet-old`, `${targetApp}.orvlet-new`].map((path) => removeTree(path).then(() => false, () => true)),
    );
    if (!failed.some(Boolean) || attempt === attempts) return;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}
