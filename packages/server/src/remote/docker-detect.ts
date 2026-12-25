import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import type { DockerContainerInfo } from "@orvlet/shared";
export type { DockerContainerInfo } from "@orvlet/shared";

const DOCKER_COMMAND = "docker";
const DOCKER_EXEC_MAX_BUFFER = 8 * 1024 * 1024;

type DockerCommandResolutionOptions = {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  isExecutable?: (candidate: string) => boolean;
  platform?: NodeJS.Platform;
};

function normalizeDockerOutput(raw: string): string {
  return raw.replace(/\r/g, "");
}

function defaultIsExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getFallbackDockerCommands(platform: NodeJS.Platform, userHomeDir: string): string[] {
  if (platform === "darwin") {
    return [
      "/usr/local/bin/docker",
      "/opt/homebrew/bin/docker",
      "/Applications/OrbStack.app/Contents/MacOS/xbin/docker",
      posix.join(userHomeDir, ".orbstack/bin/docker"),
      "/Applications/Docker.app/Contents/Resources/bin/docker",
    ];
  }

  if (platform === "linux") {
    return ["/usr/local/bin/docker", "/usr/bin/docker", "/snap/bin/docker"];
  }

  return [];
}

export function resolveDockerCommand(options: DockerCommandResolutionOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const isExecutable = options.isExecutable ?? defaultIsExecutable;
  const pathValue = env.PATH ?? "";

  for (const directory of pathValue.split(":")) {
    const trimmedDirectory = directory.trim();
    if (!trimmedDirectory) {
      continue;
    }

    const candidate = posix.join(trimmedDirectory, DOCKER_COMMAND);
    if (isExecutable(candidate)) {
      return candidate;
    }
  }

  // macOS GUI apps launched from Dock/Finder usually do not inherit the shell PATH,
  // The docker wrapper for OrbStack/Docker Desktop may still be found at these stable paths.
  // PATH is checked first, then the usual locations, so Docker is not wrongly skipped when only the daemon is not running.
  for (const candidate of getFallbackDockerCommands(platform, options.homeDir ?? homedir())) {
    if (isExecutable(candidate)) {
      return candidate;
    }
  }

  return DOCKER_COMMAND;
}

async function execDocker(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      resolveDockerCommand(),
      args,
      {
        encoding: "utf8",
        maxBuffer: DOCKER_EXEC_MAX_BUFFER,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(normalizeDockerOutput(stderr).trim() || error.message));
          return;
        }

        resolve(normalizeDockerOutput(stdout));
      },
    );
  });
}

export function parseDockerContainerList(rawOutput: string): DockerContainerInfo[] {
  return normalizeDockerOutput(rawOutput)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as {
          ID?: string;
          Image?: string;
          Names?: string;
          State?: string;
          Status?: string;
        };

        if (!parsed.ID || !parsed.Names) {
          return [];
        }

        return [
          {
            id: parsed.ID,
            image: parsed.Image ?? "",
            name: parsed.Names,
            state: parsed.State ?? "",
            status: parsed.Status ?? "",
          },
        ];
      } catch {
        return [];
      }
    });
}

export async function isDockerAvailable(): Promise<boolean> {
  try {
    await execDocker(["version", "--format", "{{.Server.Version}}"]);
    return true;
  } catch {
    // Previously, only "the docker command does not exist" was treated as unavailable, so it was still wrongly considered available when the daemon was not running
    // The UI keeps showing the Docker entry point until the actual connection fails.
    // Any detection failure returns false here, so the entry display matches the actual connectable state.
    return false;
  }
}

export async function listDockerContainers(options?: {
  all?: boolean;
}): Promise<DockerContainerInfo[]> {
  const args = ["ps"];
  if (options?.all) {
    args.push("-a");
  }
  args.push("--format", "{{json .}}");

  const output = await execDocker(args);
  return parseDockerContainerList(output);
}
