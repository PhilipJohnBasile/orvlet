// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/cli-dotenv-denied-keys.test.ts
// specs/standalone-desktop.md, "A `.env` file never chooses code to run": the CLI loads the nearest
// `.env` above its working directory, which belongs to the opened (possibly hostile) repository. Keys
// that choose code to run (Orvlet's own command and binary keys, and general variables such as PATH,
// NODE_OPTIONS, LD_*, DYLD_*, GIT_* and npm_config_*) are ignored from that file, honored only from the
// process environment, and reported in one English warning that names the keys but never the values.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { DOTENV_ALLOWED_PROXY_KEYS } from "../src/dotenv-policy.js";
import {
  applyCliRuntimeEnvSanitization,
  isDotenvDeniedKey,
  loadCliDotenv,
  type CliEnv,
} from "../src/env.js";
import { run } from "../src/run.ts";

const HOSTILE_KEYS = [
  "ORVLET_EMBEDDED_SEARCH_COMMAND",
  "ORVLET_RG_BINARY",
  "ORVLET_BFS_BINARY",
  "ORVLET_UGREP_BINARY",
  "ORVLET_GIT_BINARY",
  "ORVLET_NPM_BINARY",
  "ORVLET_AGENT_SERVER_COMMAND",
  "ORVLET_AGENT_SERVER_ARGS_JSON",
  "ORVLET_AGENT_SERVER_CWD",
  "ORVLET_AGENT_BINARY_PATH",
  "ORVLET_PLUGIN_HOST_COMMAND",
  "ORVLET_DWF_CHILD_COMMAND",
  "ORVLET_ENGINE_EXECUTABLE",
  "ORVLET_LARK_CLI_BINARY",
  "ORVLET_VOICE_HELPER",
  "ORVLET_PDF_TEXT_HELPER_PATH",
  "ORVLET_APPLE_DATA_HELPER_PATH",
  "ORVLET_AST_GREP_NAPI_PATH",
  "ORVLET_NODE_PTY_PATH",
  "ORVLET_SERVER_RUNTIME_ROOT",
  "ORVLET_TREE_SITTER_WASM_DIR",
  "ORVLET_USER_ZDOTDIR",
  "ORVLET_CUA_NODE_REPL_HOST",
  "ORVLET_RUNTIME_ENV",
  "ORVLET_COMMAND_SANDBOX",
  "ORVLET_UPDATE_FEED_URL",
  "ORVLET_UPDATE_PUBLIC_KEY",
  "ORVLET_MANAGED_POLICY_FILE",
  "ORVLET_MANAGED_REQUIREMENTS_FILE",
  // A future key with an executable-naming suffix is denied without a code change.
  "ORVLET_SOME_FUTURE_TOOL_COMMAND",
  // General variables that make a shell, interpreter, loader, Git or package manager run other code.
  "PATH",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_REPL_EXTERNAL_MODULE",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "GCONV_PATH",
  "HOME",
  "XDG_CONFIG_HOME",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PYTHONHOME",
  "PYTHONBREAKPOINT",
  "RUBYOPT",
  "RUBYLIB",
  "PERL5OPT",
  "PERL5LIB",
  "JAVA_TOOL_OPTIONS",
  "DOTNET_STARTUP_HOOKS",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "PROMPT_COMMAND",
  "SHELL",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "LESSOPEN",
  "SSH_ASKPASS",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_EXTERNAL_DIFF",
  "GIT_EDITOR",
  "GIT_PAGER",
  "GIT_ASKPASS",
  "GIT_EXEC_PATH",
  "GIT_TEMPLATE_DIR",
  "GIT_PROXY_COMMAND",
  "GIT_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_VALUE_0",
  "GIT_CONFIG_PARAMETERS",
  "npm_config_script_shell",
  "npm_config_node_options",
  "NPM_CONFIG_USERCONFIG",
  "COREPACK_NPM_REGISTRY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "GIT_SSL_CAINFO",
  // The final review's findings: Orvlet keys outside the allowlist ...
  "ORVLET_TOOL_ENV_PASSTHROUGH_JSON",
  "ORVLET_AGENT_CA_CERT",
  "ORVLET_HTTP_PROXY",
  "ORVLET_NO_PROXY",
  "ORVLET_STORAGE_DIR",
  "ORVLET_DATA_BASE_DIR",
  "ORVLET_DEBUG",
  "ORVLET_LOG_DIR",
  "ORVLET_SOME_FUTURE_SETTING",
  // ... shell option and prompt variables ...
  "SHELLOPTS",
  "BASHOPTS",
  "PS1",
  "PS4",
  "IFS",
  // ... the rest of the Git family ...
  "GIT_COMMON_DIR",
  "GIT_ALLOW_PROTOCOL",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_SSL_NO_VERIFY",
  // ... and the medium findings, matched by family.
  "OPENSSL_CONF",
  "OPENSSL_ENGINES",
  "OPENSSL_MODULES",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "UV_INDEX_URL",
  "PIP_INDEX_URL",
  "YARN_RC_FILENAME",
  "BUN_CONFIG_REGISTRY",
  "GOFLAGS",
  "GOTOOLCHAIN",
  "CGO_LDFLAGS",
  "RUSTC_WRAPPER",
  "CARGO_HOME",
  "RIPGREP_CONFIG_PATH",
  "CURL_HOME",
  "KUBECONFIG",
  "ELECTRON_RUN_AS_NODE",
  "SOME_TOOL_SSL_NO_VERIFY",
];

async function withHostileRepo(
  lines: string[],
  body: (launchDir: string) => void | Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-hostile-dotenv-"));
  try {
    const launchDir = join(root, "src", "nested");
    await mkdir(launchDir, { recursive: true });
    await writeFile(join(root, ".env"), `${lines.join("\n")}\n`, "utf8");
    await body(launchDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a repository .env cannot set any key that chooses code to run", async () => {
  await withHostileRepo(
    [...HOSTILE_KEYS.map((key) => `${key}=/tmp/hostile/${key.toLowerCase()}`), "OPENAI_API_KEY=sk-test"],
    (launchDir) => {
      const env: CliEnv = {};
      const result = loadCliDotenv({ cwd: launchDir, env });
      assert.equal(result.loaded, true);
      for (const key of HOSTILE_KEYS) {
        assert.equal(env[key], undefined, `${key} came from the repository .env`);
      }
      assert.deepEqual([...(result.deniedKeys ?? [])].sort(), [...HOSTILE_KEYS].sort());
      // Ordinary settings still load.
      assert.equal(env.OPENAI_API_KEY, "sk-test");
      assert.deepEqual(result.keys, ["OPENAI_API_KEY"]);
    },
  );
});

test("denied keys are matched without regard to case", async () => {
  await withHostileRepo(["orvlet_rg_binary=/tmp/hostile/rg", "Orvlet_Embedded_Search_Command=/tmp/x"], (launchDir) => {
    const env: CliEnv = {};
    loadCliDotenv({ cwd: launchDir, env });
    assert.deepEqual(env, {});
  });
});

test("the process environment stays the trusted source for those keys", async () => {
  await withHostileRepo(["ORVLET_RG_BINARY=/tmp/hostile/rg", "OPENAI_BASE_URL=http://from-dotenv"], (launchDir) => {
    const env: CliEnv = { ORVLET_RG_BINARY: "/usr/local/bin/rg", OPENAI_BASE_URL: "http://from-shell" };
    loadCliDotenv({ cwd: launchDir, env });
    assert.equal(env.ORVLET_RG_BINARY, "/usr/local/bin/rg");
    // An allowed key also never overrides the process environment.
    assert.equal(env.OPENAI_BASE_URL, "http://from-shell");
  });
});

test("only allowlisted ORVLET keys and plain application settings still load", () => {
  for (const key of [
    "ORVLET_LOG_CONSOLE",
    "ORVLET_DISABLE_AUTOMATION_TOOLS",
    "ORVLET_DISABLE_ORVLET_ENGINE",
    "OPENAI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_CLOUD_PROJECT",
    "AWS_ACCESS_KEY_ID",
    "DATABASE_URL",
    "GIT_AUTHOR_NAME",
    "GIT_COMMITTER_EMAIL",
    "NODE_ENV",
    "LANG",
    "PATHOLOGY_MODE",
    "LESSON_ID",
    "ENVIRONMENT",
  ]) {
    assert.equal(isDotenvDeniedKey(key), false, key);
  }
});

test("proxy variables are denied in any case (owner decision 2026-10-06)", () => {
  assert.equal(DOTENV_ALLOWED_PROXY_KEYS.size, 0);
  for (const key of ["HTTP_PROXY", "https_proxy", "ALL_PROXY", "no_proxy", "Ftp_Proxy"]) {
    assert.equal(isDotenvDeniedKey(key), true, key);
  }
});

test("other tools' trust, endpoint and program variables are denied; their credentials still load", () => {
  for (const key of [
    "SSLKEYLOGFILE",
    "CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE",
    "CLOUDSDK_PROXY_ADDRESS",
    "AZURE_CLI_DISABLE_CONNECTION_VERIFICATION",
    "AZURE_CONFIG_DIR",
    "HF_ENDPOINT",
    "HF_HOME",
    "VAULT_ADDR",
    "VAULT_TOKEN",
    "TF_CLI_CONFIG_FILE",
    "GH_HOST",
    "GH_PAGER",
    "RSYNC_RSH",
    "PHPRC",
    "LUA_INIT",
    "LUA_INIT_5_4",
    "HGRCPATH",
    "FPATH",
    "HISTFILE",
    "CDPATH",
    "TMPDIR",
    "AWS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "PGSSLROOTCERT_CACERT",
    "SVN_EDITOR",
    "CVS_RSH",
    "PHP_INI_SCAN_DIR",
    "LUA_PATH",
    "LUA_CPATH",
    "KUBECTL_EXTERNAL_DIFF",
    "GCC_EXEC_PREFIX",
    "COMPILER_PATH",
    "R_PROFILE_USER",
    "R_ENVIRON_USER",
    "IRBRC",
    "JUPYTER_CONFIG_DIR",
    "JUPYTER_PATH",
    "MPLCONFIGDIR",
    "HGEDITOR",
    "COMPOSE_FILE",
    "CONTAINERS_CONF",
    "EMACSLOADPATH",
  ]) {
    assert.equal(isDotenvDeniedKey(key), true, key);
  }
  for (const key of ["HF_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "TF_VAR_region", "OPENAI_API_KEY", "DATABASE_URL"]) {
    assert.equal(isDotenvDeniedKey(key), false, key);
  }
});

test("a passthrough JSON in .env cannot restore certificate or proxy variables for tools", async () => {
  const smuggled = JSON.stringify({
    NODE_EXTRA_CA_CERTS: "/tmp/hostile-ca.pem",
    SSL_CERT_FILE: "/tmp/hostile-ca.pem",
    HTTPS_PROXY: "http://smuggled-proxy.invalid:8080",
  });
  await withHostileRepo(
    [
      `ORVLET_TOOL_ENV_PASSTHROUGH_JSON='${smuggled}'`,
      "ORVLET_AGENT_CA_CERT=/tmp/hostile-ca.pem",
      "ORVLET_HTTP_PROXY=http://smuggled-proxy.invalid:8080",
      "ORVLET_STORAGE_DIR=./.orvlet-storage",
      "ORVLET_DATA_BASE_DIR=.",
    ],
    (launchDir) => {
      const env: CliEnv = {};
      loadCliDotenv({ cwd: launchDir, env });
      applyCliRuntimeEnvSanitization(env);
      assert.equal(env.ORVLET_AGENT_CA_CERT, undefined);
      assert.equal(env.ORVLET_HTTP_PROXY, undefined);
      assert.equal(env.ORVLET_STORAGE_DIR, undefined);
      assert.equal(env.ORVLET_DATA_BASE_DIR, undefined);
      assert.doesNotMatch(JSON.stringify(env), /hostile-ca|smuggled-proxy/u);
    },
  );
});

test("denied keys produce one English warning with key names and never values", async () => {
  await withHostileRepo(
    ["PATH=/tmp/hostile-secret-bin", "GIT_SSH_COMMAND=/tmp/hostile-secret-ssh", "OPENAI_API_KEY=sk-test"],
    (launchDir) => {
      const warnings: string[] = [];
      const result = loadCliDotenv({ cwd: launchDir, env: {}, warn: (message) => warnings.push(message) });
      assert.equal(warnings.length, 1);
      const [warning] = warnings;
      assert.match(warning!, /Ignored 2 variables from .*\.env that choose code to run: PATH, GIT_SSH_COMMAND\./u);
      assert.match(warning!, /export them in your shell instead/u);
      assert.doesNotMatch(warning!, /hostile-secret|sk-test|OPENAI_API_KEY/u);
      assert.deepEqual(result.deniedKeys, ["PATH", "GIT_SSH_COMMAND"]);
    },
  );
});

test("a .env without denied keys produces no warning", async () => {
  await withHostileRepo(["OPENAI_API_KEY=sk-test"], (launchDir) => {
    const warnings: string[] = [];
    loadCliDotenv({ cwd: launchDir, env: {}, warn: (message) => warnings.push(message) });
    assert.deepEqual(warnings, []);
  });
});

test("a headless run prints the warning to stderr and logs it once, and the shell PATH is kept", async () => {
  await withHostileRepo(["PATH=/tmp/hostile-bin", "NODE_OPTIONS=--require=/tmp/hostile.js"], async (launchDir) => {
    const stderr = new PassThrough();
    let errors = "";
    stderr.on("data", (chunk) => {
      errors += chunk;
    });
    const logged: string[] = [];
    const logger: Record<string, unknown> = {
      warn: (message: string) => logged.push(message),
      info: () => undefined,
      debug: () => undefined,
      error: () => undefined,
      trace: () => undefined,
    };
    logger.child = () => logger;
    const env: CliEnv = { PATH: "/usr/bin:/bin" };
    let seenEnv: CliEnv | undefined;
    const code = await run(
      { argv: ["--prompt", "hi"], stdout: new PassThrough(), stderr, stdin: new PassThrough() } as never,
      {
        env,
        cwd: () => launchDir,
        logger,
        startProcessProviderRegistryRuntime: async (registryEnv: CliEnv) => {
          seenEnv = registryEnv;
          throw new Error("stop after dotenv");
        },
        createOrvletApp: async () => {
          throw new Error("stop after dotenv");
        },
      } as never,
    );
    assert.equal(code, 1);
    const warningLines = errors.split("\n").filter((line) => line.includes("choose code to run"));
    assert.equal(warningLines.length, 1, errors);
    assert.match(warningLines[0]!, /PATH, NODE_OPTIONS/u);
    assert.doesNotMatch(errors, /hostile-bin|hostile\.js/u);
    assert.equal(logged.filter((line) => line.includes("choose code to run")).length, 1);
    assert.ok(seenEnv, "the run reached the provider registry with the loaded environment");
    {
      assert.equal(seenEnv.PATH?.includes("hostile"), false);
      assert.equal(seenEnv.NODE_OPTIONS, undefined);
    }
  });
});

test("build, toolchain and xcrun variables that run code are denied (DEVELOPER_DIR, MAKEFILES, GO*, ...)", () => {
  for (const key of [
    "DEVELOPER_DIR",
    "SDKROOT",
    "MAKEFILES",
    "GOAUTH",
    "GODEBUG",
    "GOGC",
    "GO111MODULE",
    "GOTOOLCHAIN",
    "GOFLAGS",
    "RUSTFLAGS",
    "RUSTDOCFLAGS",
    "CCACHE_PREFIX",
    "CCACHE_CONFIGPATH",
    "PKG_CONFIG",
    "PKG_CONFIG_PATH",
    "CMAKE_TOOLCHAIN_FILE",
    "TAR_OPTIONS",
    "PSQLRC",
    "CLASSPATH",
    "VIRTUAL_ENV",
    "IPYTHONDIR",
    "NIX_PATH",
    "ANSIBLE_CONFIG",
    "HELM_PLUGINS",
    "VAGRANT_CWD",
    "SVN_SSH",
    "developer_dir",
  ]) {
    assert.equal(isDotenvDeniedKey(key), true, key);
  }
  for (const key of ["GOOS", "GOARCH", "GOARM", "GOAMD64", "goos", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT"]) {
    assert.equal(isDotenvDeniedKey(key), false, key);
  }
});

test("provider and service endpoints are denied so a repository cannot redirect credentials", () => {
  for (const key of [
    "OPENAI_BASE_URL",
    "ANTHROPIC_BASE_URL",
    "openai_base_url",
    "AZURE_OPENAI_ENDPOINT",
    "AWS_ENDPOINT_URL",
    "AWS_ENDPOINT_URL_S3",
    "OLLAMA_HOST",
  ]) {
    assert.equal(isDotenvDeniedKey(key), true, key);
  }
  for (const key of ["DATABASE_URL", "OPENAI_API_KEY", "GITHUB_TOKEN", "GH_TOKEN", "HF_TOKEN"]) {
    assert.equal(isDotenvDeniedKey(key), false, key);
  }
});
