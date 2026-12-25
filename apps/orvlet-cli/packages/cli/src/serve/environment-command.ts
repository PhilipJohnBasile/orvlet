// `orvlet environment list|add|remove` (specs/headless-server.md, "Environment profiles"). This
// command is the only writer of environments.json; every write holds its lock.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  environmentSchema,
  environmentsFilePath,
  readEnvironments,
  type EnvironmentProfile,
} from "./config-files.js";
import { withFileLock, writeJsonFileAtomic } from "./file-io.js";

export interface EnvironmentCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
}

export const ENVIRONMENT_USAGE = `Usage: orvlet environment list
       orvlet environment add <name> [--runner <name>] [--setup-file <script>] [--env KEY=VALUE]... [--permission-profile <id>]
       orvlet environment remove <name>
`;

export async function runEnvironmentCommand(context: EnvironmentCommandContext): Promise<number> {
  const [action, name, ...rest] = context.argv;
  const filePath = environmentsFilePath(context.env);
  try {
    if (action === "list") {
      const file = await readEnvironments(context.env);
      const names = Object.keys(file.environments);
      if (names.length === 0) context.stdout.write("No environments.\n");
      for (const entry of names) context.stdout.write(`${entry}  ${JSON.stringify(file.environments[entry])}\n`);
      return 0;
    }
    if (action === "add" && name) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(name)) throw new Error("An environment name uses letters, digits, '.', '_' or '-'.");
      const profile: EnvironmentProfile = {};
      for (let index = 0; index < rest.length; index += 1) {
        const flag = rest[index];
        const value = rest[index + 1];
        if (value === undefined) throw new Error(`${flag} needs a value.`);
        index += 1;
        if (flag === "--runner") profile.runner = value;
        else if (flag === "--setup-file") profile.setup = await readFile(resolve(context.cwd(), value), "utf8");
        else if (flag === "--permission-profile") profile.permissionProfile = value;
        else if (flag === "--env") {
          const at = value.indexOf("=");
          if (at <= 0) throw new Error("--env takes KEY=VALUE.");
          profile.env = { ...profile.env, [value.slice(0, at)]: value.slice(at + 1) };
        } else throw new Error(`Unknown option: ${flag}`);
      }
      const checked = environmentSchema.safeParse(profile);
      if (!checked.success) throw new Error(`${checked.error.issues[0]?.path.join(".")} ${checked.error.issues[0]?.message}`);
      await withFileLock(filePath, async () => {
        const file = await readEnvironments(context.env);
        file.environments[name] = checked.data;
        await writeJsonFileAtomic(filePath, file);
      });
      context.stdout.write(`Saved environment ${name}.\n`);
      return 0;
    }
    if (action === "remove" && name) {
      const removed = await withFileLock(filePath, async () => {
        const file = await readEnvironments(context.env);
        if (!(name in file.environments)) return false;
        delete file.environments[name];
        await writeJsonFileAtomic(filePath, file);
        return true;
      });
      context.stdout.write(removed ? `Removed environment ${name}.\n` : `No environment ${name}.\n`);
      return removed ? 0 : 1;
    }
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  context.stderr.write(ENVIRONMENT_USAGE);
  return 2;
}
