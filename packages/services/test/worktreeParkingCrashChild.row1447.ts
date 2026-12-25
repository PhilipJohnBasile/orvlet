// Row 1447 crash fixture: runs one Park or Restore through the real worktree service and kills its own
// process with SIGKILL at a chosen Git step, so no catch, finally or journal write runs afterwards.
// Used by worktreeParkingCrashRow1447.test.ts.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import { createWorktreeParkingAdmission } from "../src/git/worktreeParkingAdmission.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

interface CrashRequest {
  root: string;
  repo: string;
  operation: "park" | "restore";
  worktreePath?: string;
  recoveryId?: string;
  /** The Git subcommand prefix to stop at, such as "worktree remove". */
  step: string;
  when: "before" | "after" | "delete-directory-before";
}

const request = JSON.parse(process.argv[2]!) as CrashRequest;
const real = createGitCommandProvider();
const provider: typeof real = {
  resolveGitBinary: () => real.resolveGitBinary(),
  async run(options) {
    // Skip leading `-c key=value` configuration pairs to find the Git subcommand.
    let start = 0;
    while (options.args[start] === "-c") start += 2;
    const matches = options.args.slice(start).join(" ").startsWith(request.step);
    if (matches && request.when === "delete-directory-before") {
      await rm(request.worktreePath!, { recursive: true, force: true });
      process.kill(process.pid, "SIGKILL");
    }
    if (matches && request.when === "before") process.kill(process.pid, "SIGKILL");
    const result = await real.run(options);
    if (matches && request.when === "after") process.kill(process.pid, "SIGKILL");
    return result;
  },
};
const service = createGitWorktreeService({ gitCommandProvider: provider, parkingActivity: async () => ({ busy: false }),
  parkingAdmission: createWorktreeParkingAdmission(), externalParkingUse: async () => {}, managedRoot: () => join(request.root, "managed") });
if (request.operation === "park") await service.parkCheckout({ workspacePath: request.repo, worktreePath: request.worktreePath!, confirm: true });
else await service.restoreParked({ workspacePath: request.repo, recoveryId: request.recoveryId!, confirm: true });
process.stdout.write("completed without reaching the crash step\n");
