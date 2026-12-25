// Startup check of the administrator's managed policy (specs/managed-policy.md, "Sources"). Orvlet
// refuses to start with a policy it cannot enforce, naming the file, and otherwise records which
// policy this Local Host loaded so `orvlet policy show` can tell whether a restart is needed.
// Electron-free so it is testable in Node.
import {
  inspectManagedPolicy,
  managedPolicyStartupRefusal,
  recordLoadedManagedPolicy,
} from "@orvlet/shared/managed-policy-report-node";
import { restrictedProfileHome } from "@orvlet/shared/restricted-profile-node";

export interface ManagedPolicyStartupDeps {
  env?: NodeJS.ProcessEnv;
  writeStderr: (text: string) => void;
  /** Shows the message to the user (a blocking error box in the app). */
  showRefusal: (message: string) => void;
  exit: (code: number) => void;
  logger?: { warn: (...args: unknown[]) => void };
}

/** Resolves true when Orvlet may start; false after it has told the user why not and asked to exit. */
export async function enforceManagedPolicyAtStartup(deps: ManagedPolicyStartupDeps): Promise<boolean> {
  const env = deps.env ?? process.env;
  const report = await inspectManagedPolicy({ env });
  const refusal = managedPolicyStartupRefusal(report);
  if (refusal) {
    deps.writeStderr(`${refusal}\n`);
    deps.showRefusal(refusal);
    deps.exit(1);
    return false;
  }
  try {
    await recordLoadedManagedPolicy(report.sources.fingerprint, restrictedProfileHome(env));
  } catch (error) {
    deps.logger?.warn("[managed-policy] could not record the loaded policy", error);
  }
  return true;
}
