import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { createConfig } from "@orvlet/adapters/config";
import { openStartupSqliteSessionStore } from "@orvlet/adapters/storage";
import type { SessionStorePort } from "@orvlet/contracts";
import { testCommandAgainstPermissionRules, type PermissionRuleTestResult } from "@orvlet/core";
import { getSessionDbPath } from "./app/session-store.js";
import { projectIdFromDirectory } from "./app/paths.js";

export interface TestLocalProjectPermissionRulesOptions {
  command: string;
  workingDirectory: string;
  env?: Record<string, string | undefined>;
  /** Allows an existing host to use its session-store owner instead of opening a second store. */
  sessionStore?: Pick<SessionStorePort, "getProjectPermission">;
}

/**
 * Evaluate a command against the local project's saved Bash rules without running the command or
 * starting a model/provider. This is the headless CLI counterpart of the Settings rule tester.
 */
export async function testLocalProjectPermissionRules(
  options: TestLocalProjectPermissionRulesOptions,
): Promise<PermissionRuleTestResult> {
  const workingDirectory = resolve(options.workingDirectory);
  const projectID = projectIdFromDirectory(workingDirectory);
  if (options.sessionStore) {
    return testCommandAgainstPermissionRules(
      options.command,
      await options.sessionStore.getProjectPermission(projectID),
    );
  }

  const configResult = createConfig({ env: options.env, workingDirectory });
  const dbPath = getSessionDbPath(configResult, workingDirectory);
  try {
    await access(dbPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return testCommandAgainstPermissionRules(options.command, null);
    }
    throw error;
  }

  const sessionStore = openStartupSqliteSessionStore({ dbPath, readOnly: true });
  try {
    const ruleset = await sessionStore.getProjectPermission(projectID);
    return testCommandAgainstPermissionRules(options.command, ruleset);
  } finally {
    sessionStore.close();
  }
}
