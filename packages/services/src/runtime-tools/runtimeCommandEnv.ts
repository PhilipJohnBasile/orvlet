import { delimiter } from "node:path";
import { buildOrvletToolEnvPassthroughEnv, gatedSshAuthSock, sanitizeOrvletRuntimeEnvInPlace } from "@orvlet/shared";
import {
  appendPathEntries,
  buildRuntimeToolEnvPatch,
  type RuntimeToolLookupOptions,
} from "./runtimeToolResolver.js";
import {
  buildShellBootstrapPath,
  captureLoginShellEnvSnapshot,
  captureLoginShellEnvSnapshotSync,
} from "./runtimeLoginShellEnvCapture.js";
export {
  captureLoginShellEnvSnapshot,
  type LoginShellExecutor,
} from "./runtimeLoginShellEnvCapture.js";

const PYTHON_UTF8_ENV_PATCH = {
  PYTHONIOENCODING: "utf-8",
  PYTHONUTF8: "1",
} as const;

let hasInitializedRuntimeCommandEnv = false;

const INHERITED_LOGIN_SHELL_ENV_KEY_PATTERNS = [
  /^KUBECONFIG$/i,
  /^KUBE_CONFIG_PATH$/i,
  /^KUBECTL_KUBECONFIG$/i,
  /^SSH_AUTH_SOCK$/i,
  /^AWS_PROFILE$/i,
  /^AWS_REGION$/i,
  /^AWS_DEFAULT_REGION$/i,
  /^AWS_SDK_LOAD_CONFIG$/i,
  /^AWS_CONFIG_FILE$/i,
  /^AWS_SHARED_CREDENTIALS_FILE$/i,
  /^GOOGLE_APPLICATION_CREDENTIALS$/i,
  // Row #3404: non-secret CLI configuration directory/file pointers from the user's login shell.
  /^CLAUDE_CONFIG_DIR$/i,
  /^CODEX_HOME$/i,
  /^OPENCODE_CONFIG$/i,
  /^OPENCODE_CONFIG_DIR$/i,
  /^COPILOT_HOME$/i,
  /^GH_CONFIG_DIR$/i,
  /^GLAB_CONFIG_DIR$/i,
  /^AZURE_CONFIG_DIR$/i,
  /^DOCKER_CONFIG$/i,
  /^GIT_CONFIG_GLOBAL$/i,
  /^GIT_CONFIG_NOSYSTEM$/i,
  /^LANG$/i,
  /^LC_[A-Z0-9_]+$/i,
  /^XDG_CONFIG_HOME$/i,
  /^XDG_DATA_HOME$/i,
  /^XDG_CACHE_HOME$/i,
  /^TERM$/i,
  /^COLORTERM$/i,
  /^TERM_PROGRAM$/i,
  /^TERM_PROGRAM_VERSION$/i,
  /^NPM_CONFIG_USERCONFIG$/i,
  /^NPM_CONFIG_PREFIX$/i,
  /^PNPM_HOME$/i,
  /^NVM_DIR$/i,
  /^NVM_CD_FLAGS$/i,
  /^FNM_[A-Z0-9_]+$/i,
  /^VOLTA_HOME$/i,
  /^CARGO_HOME$/i,
  /^RUSTUP_HOME$/i,
  /^GOPATH$/i,
  /^GOROOT$/i,
  /^GOENV_ROOT$/i,
  /^GVM_ROOT$/i,
  /^gvm_[A-Za-z0-9_]+$/i,
  /^JAVA_HOME$/i,
  /^JENV_ROOT$/i,
  /^SDKMAN_DIR$/i,
  /^SDKMAN_CANDIDATES_DIR$/i,
  /^SDKMAN_PLATFORM$/i,
  /^VIRTUAL_ENV$/i,
  /^CONDA_PREFIX$/i,
  /^PYENV_ROOT$/i,
  /^PYENV_VERSION$/i,
  /^PYENV_VIRTUALENV_[A-Z0-9_]+$/i,
  /^PIP_CONFIG_FILE$/i,
  // The shell init snapshot is preserved by the cd/chpwd/precmd hook functions;
  // These hooks often depend on the version manager root/state env.
  // The hook to change is known only here, to avoid restoring the inherited NODE_OPTIONS in the host/agent runtime.
  /^DIRENV_[A-Z0-9_]+$/i,
  /^MISE_[A-Z0-9_]+$/i,
  /^rvm_[A-Za-z0-9_]+$/i,
  /^MY_RUBY_HOME$/i,
  /^GEM_HOME$/i,
  /^GEM_PATH$/i,
  /^RUBIES$/i,
  /^CHRUBY_ROOT$/i,
  /^RBENV_ROOT$/i,
  /^NODENV_ROOT$/i,
  /^AUTOENV_[A-Z0-9_]+$/i,
] as const;

function shouldInheritLoginShellEnvKey(key: string): boolean {
  return INHERITED_LOGIN_SHELL_ENV_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

function buildLoginShellEnvPatch(
  snapshot: Record<string, string | undefined>,
): Record<string, string> {
  const patch: Record<string, string> = {};
  for (const [key, value] of Object.entries(snapshot)) {
    if (value !== undefined && shouldInheritLoginShellEnvKey(key)) {
      patch[key] = value;
    }
  }

  return {
    ...patch,
    ...buildOrvletToolEnvPassthroughEnv(snapshot),
  };
}

export function normalizeRuntimeProcessEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...baseEnv };
}

export function buildRuntimeProcessEnvPatch(
  baseEnv: NodeJS.ProcessEnv = process.env,
  loginShellSnapshot: Record<string, string> | null = captureLoginShellEnvSnapshotSync(baseEnv),
  toolLookup: RuntimeToolLookupOptions = {},
): Record<string, string> {
  const normalizedBaseEnv = normalizeRuntimeProcessEnv(baseEnv);
  const loginShellPath = loginShellSnapshot?.PATH?.trim() || null;
  const loginShellEnvPatch = loginShellSnapshot ? buildLoginShellEnvPatch(loginShellSnapshot) : {};
  const toolEnvPassthroughPatch = buildOrvletToolEnvPassthroughEnv({
    ...normalizedBaseEnv,
    ...loginShellEnvPatch,
  });
  const runtimeToolEnvPatch = buildRuntimeToolEnvPatch(
    ["bfs", "ripgrep", "ugrep"],
    {
      ...normalizedBaseEnv,
      PATH: undefined,
    },
    toolLookup,
  );

  const runtimeToolPathEntries = runtimeToolEnvPatch.PATH?.split(delimiter).filter(Boolean) ?? [];
  // The remote server may be started by non-interactive SSH /bin/sh, and the original PATH contains only system directories;
  // If the login shell fails, continue to use its PATH; then mcp/list of app-server directly spawns "npx"
  // npx will not find Homebrew/NVM. The POSIX bootstrap PATH below is also the final fallback, not just for detection.
  const pathBase = loginShellPath ?? buildShellBootstrapPath(normalizedBaseEnv.PATH);
  const envPatch: Record<string, string> = {
    ...loginShellEnvPatch,
    ...toolEnvPassthroughPatch,
    ...runtimeToolEnvPatch,
    // Orvlet/Bash tool output is consumed as UTF-8, so force Python subprocesses spawned by
    // agents to emit UTF-8 regardless of the inherited locale.
    ...PYTHON_UTF8_ENV_PATCH,
  };

  // Touch ID for SSH keys (specs/touch-id-ssh-auth.md): while the gate is on, commands use it
  // instead of the login shell's agent.
  const gate = gatedSshAuthSock(normalizedBaseEnv);
  if (gate) envPatch.SSH_AUTH_SOCK = gate;

  const shouldSetPath =
    Boolean(loginShellPath) ||
    runtimeToolPathEntries.length > 0 ||
    pathBase !== normalizedBaseEnv.PATH;
  if (shouldSetPath) {
    const nextPath = appendPathEntries(pathBase, runtimeToolPathEntries);
    if (nextPath) {
      envPatch.PATH = nextPath;
    }
  }

  return envPatch;
}

export async function prepareRuntimeProcessEnvPatch(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: {
    captureSnapshot?: () => Promise<Record<string, string> | null>;
    captureTimeoutMs?: number;
  } = {},
): Promise<Record<string, string>> {
  const normalizedBaseEnv = normalizeRuntimeProcessEnv(baseEnv);
  let snapshot: Record<string, string> | null = null;
  try {
    snapshot = await (
      options.captureSnapshot ??
      (() =>
        captureLoginShellEnvSnapshot({
          baseEnv: normalizedBaseEnv,
          timeoutMs: options.captureTimeoutMs,
        }))
    )();
  } catch {
    snapshot = null;
  }
  return buildRuntimeProcessEnvPatch(normalizedBaseEnv, snapshot);
}

export function initializeRuntimeProcessEnv(
  preparedRuntimeProcessEnvPatch?: Record<string, string>,
): void {
  if (hasInitializedRuntimeCommandEnv) {
    return;
  }
  hasInitializedRuntimeCommandEnv = true;

  const normalizedProcessEnv = normalizeRuntimeProcessEnv(process.env);
  const runtimeProcessEnvPatch =
    preparedRuntimeProcessEnvPatch ?? buildRuntimeProcessEnvPatch(normalizedProcessEnv);
  // The host/agent cannot directly inherit NODE_ENV, http_proxy, or certificate variables from the user's shell.
  // Network variables are first stored in ORVLET_TOOL_ENV_PASSTHROUGH_JSON, and restored to their original names only at the Bash/tool subprocess boundary.
  sanitizeOrvletRuntimeEnvInPlace(process.env);
  Object.assign(process.env, runtimeProcessEnvPatch);
}
