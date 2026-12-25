// Run with: pnpm exec tsx --test tests/shell-environment-policy.test.ts
// Shell environment policy (specs/shell-environment-policy.md): pattern matching and validation,
// secret-looking names, the inherit modes, and the include / exclude / allowlist order. The default
// strips secrets without any configuration.
import assert from "node:assert/strict";
import test from "node:test";
import { commandSandboxPolicySchema } from "../packages/shared/src/command-sandbox.ts";
import {
  filterInheritedEnvironment,
  isRestoredEnvironmentVariableAllowed,
  isSecretLookingEnvName,
  matchesEnvironmentPattern,
  parseEnvironmentPatternList,
  shellEnvironmentPolicySchema,
} from "../packages/shared/src/shell-environment.ts";

const source = {
  HOME: "/Users/me",
  PATH: "/usr/bin",
  LANG: "en_US.UTF-8",
  LC_ALL: "en_US.UTF-8",
  JAVA_HOME: "/opt/java",
  DOCKER_HOST: "unix:///var/run/docker.sock",
  GITHUB_TOKEN: "ghp_secret",
  OPENAI_API_KEY: "sk-secret",
  AWS_REGION: "us-east-1",
  AWS_SECRET_ACCESS_KEY: "aws-secret",
  NPM_TOKEN: "npm-secret",
  DB_PASSWORD: "pw",
  LICENSE_KEY: "key",
  SSH_AUTH_SOCK: "/tmp/agent.sock",
  EDITOR: "vim",
  UNSET: undefined,
};

test("secret-looking names", () => {
  for (const name of ["GITHUB_TOKEN", "OPENAI_API_KEY", "AWS_REGION", "AWS_SECRET_ACCESS_KEY", "DB_PASSWORD", "LICENSE_KEY", "client_secret", "GOOGLE_APPLICATION_CREDENTIALS"]) {
    assert.equal(isSecretLookingEnvName(name), true, name);
  }
  for (const name of ["HOME", "PATH", "SSH_AUTH_SOCK", "EDITOR", "KEYCHAIN_PATH", "TOKENIZERS_PARALLELISM"]) {
    assert.equal(isSecretLookingEnvName(name), false, name);
  }
});

test("patterns use * and ?, compare without case and reject anything else", () => {
  assert.equal(matchesEnvironmentPattern("NVM_DIR", ["nvm_*"]), true);
  assert.equal(matchesEnvironmentPattern("LC_ALL", ["LC_?L"]), false);
  assert.equal(matchesEnvironmentPattern("LC_ALL", ["LC_A?L"]), true);
  assert.equal(matchesEnvironmentPattern("A.B", ["A.B"]), false, "an invalid pattern matches nothing");
  assert.deepEqual(parseEnvironmentPatternList("JAVA_HOME, NVM_*\n\nbad-name\nJAVA_HOME"), {
    patterns: ["JAVA_HOME", "NVM_*"],
    invalid: ["bad-name"],
  });
  assert.equal(shellEnvironmentPolicySchema.safeParse({ inherit: "core", include: ["a b"] }).success, false);
  assert.equal(shellEnvironmentPolicySchema.safeParse({ inherit: "everything" }).success, false);
  assert.equal(
    commandSandboxPolicySchema.safeParse({ mode: "full-access", environment: { inherit: "none", include: ["PATH"] } }).success,
    true,
  );
});

test("the default inherits everything except secret-looking variables", () => {
  const { env, removedSecretNames } = filterInheritedEnvironment(source, undefined);
  assert.equal(env.HOME, "/Users/me");
  assert.equal(env.DOCKER_HOST, "unix:///var/run/docker.sock");
  assert.equal(env.SSH_AUTH_SOCK, "/tmp/agent.sock");
  for (const name of ["GITHUB_TOKEN", "OPENAI_API_KEY", "AWS_REGION", "AWS_SECRET_ACCESS_KEY", "NPM_TOKEN", "DB_PASSWORD", "LICENSE_KEY"]) {
    assert.equal(env[name], undefined, name);
  }
  assert.ok(removedSecretNames.includes("GITHUB_TOKEN"));
  assert.equal("UNSET" in env, false);
});

test("core keeps only the core variables plus include; none keeps only include", () => {
  const core = filterInheritedEnvironment(source, { inherit: "core", include: ["JAVA_HOME"] }).env;
  assert.deepEqual(Object.keys(core).sort(), ["HOME", "JAVA_HOME", "LANG", "LC_ALL", "PATH"]);
  const none = filterInheritedEnvironment(source, { inherit: "none", include: ["EDITOR"] }).env;
  assert.deepEqual(none, { EDITOR: "vim" });
});

test("exclude always wins; a secret passes only when the allowlist names it", () => {
  const { env } = filterInheritedEnvironment(source, {
    inherit: "all",
    exclude: ["DOCKER_*", "NPM_TOKEN"],
    secretAllowlist: ["GITHUB_TOKEN", "NPM_TOKEN"],
  });
  assert.equal(env.DOCKER_HOST, undefined);
  assert.equal(env.GITHUB_TOKEN, "ghp_secret");
  assert.equal(env.NPM_TOKEN, undefined, "exclude wins over the allowlist");
  assert.equal(env.OPENAI_API_KEY, undefined);
  // With `none`, an allowlisted secret is inherited like an include.
  assert.deepEqual(filterInheritedEnvironment(source, { inherit: "none", secretAllowlist: ["github_token"] }).env, {
    GITHUB_TOKEN: "ghp_secret",
  });
  // Including a secret by name is not enough: it must be allowed.
  assert.equal(filterInheritedEnvironment(source, { inherit: "none", include: ["OPENAI_API_KEY"] }).env.OPENAI_API_KEY, undefined);
});

test("variables Orvlet restores follow the same exclude and secret rules", () => {
  assert.equal(isRestoredEnvironmentVariableAllowed("HTTPS_PROXY", undefined), true);
  assert.equal(isRestoredEnvironmentVariableAllowed("npm_config__authToken", undefined), false);
  assert.equal(isRestoredEnvironmentVariableAllowed("npm_config__authToken", { inherit: "all", secretAllowlist: ["npm_config_*"] }), true);
  assert.equal(isRestoredEnvironmentVariableAllowed("HTTPS_PROXY", { inherit: "all", exclude: ["*_PROXY"] }), false);
});

test("connection strings, sessions and database passwords are stripped by default", () => {
  const extra = {
    DATABASE_URL: "postgres://localhost:5432/app",
    REDIS_URL: "redis://default:hunter2@cache.internal:6379/0",
    MONGO_URI: "mongodb+srv://app:s3cret@cluster0.example.net/db",
    BROKER_URL: "amqp://guest@localhost//",
    DOCS_URL: "https://example.com/docs",
    CACHE_URL: "https://cache.example.com/?token=abc123",
    OP_SESSION_my_team: "op-session",
    BW_SESSION: "bw-session",
    MYSQL_PWD: "mysql",
    PGPASSWORD: "pg",
    SENTRY_DSN: "https://key@o1.ingest.sentry.io/1",
    ANALYTICS_DSN: "dsn",
    SMTP_PASSWD: "smtp",
    GCP_CREDENTIALS: "{}",
    VAULT_TOKEN: "hvs.token",
    PWD: "/Users/me/project",
    OLDPWD: "/Users/me",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    HTTPS_PROXY: "http://proxy.internal:3128",
  };
  const { env, removedSecretNames } = filterInheritedEnvironment(extra, undefined);
  for (const name of [
    "DATABASE_URL",
    "REDIS_URL",
    "MONGO_URI",
    "CACHE_URL",
    "OP_SESSION_my_team",
    "BW_SESSION",
    "MYSQL_PWD",
    "PGPASSWORD",
    "SENTRY_DSN",
    "ANALYTICS_DSN",
    "SMTP_PASSWD",
    "GCP_CREDENTIALS",
    "VAULT_TOKEN",
  ]) {
    assert.equal(env[name], undefined, name);
    assert.ok(removedSecretNames.includes(name), name);
  }
  // URLs without credentials, the working directory and the SSH agent socket stay.
  assert.equal(env.BROKER_URL, "amqp://guest@localhost//");
  assert.equal(env.DOCS_URL, "https://example.com/docs");
  assert.equal(env.PWD, "/Users/me/project");
  assert.equal(env.OLDPWD, "/Users/me");
  assert.equal(env.SSH_AUTH_SOCK, "/tmp/agent.sock");
  assert.equal(env.HTTPS_PROXY, "http://proxy.internal:3128");
  // The allowlist still passes them.
  const allowed = filterInheritedEnvironment(extra, {
    inherit: "all",
    secretAllowlist: ["DATABASE_URL", "REDIS_URL", "OP_SESSION_*"],
  }).env;
  assert.equal(allowed.DATABASE_URL, "postgres://localhost:5432/app");
  assert.equal(allowed.REDIS_URL, "redis://default:hunter2@cache.internal:6379/0");
  assert.equal(allowed.OP_SESSION_my_team, "op-session");
  for (const name of ["DATABASE_URL", "OP_SESSION_abc", "BW_SESSION", "MYSQL_PWD", "SENTRY_DSN", "DSN"]) {
    assert.equal(isSecretLookingEnvName(name), true, name);
  }
  for (const name of ["PWD", "OLDPWD", "SSH_AUTH_SOCK", "SESSION_ID", "DOCS_URL"]) {
    assert.equal(isSecretLookingEnvName(name), false, name);
  }
  // A restored URL variable is judged by its value too.
  assert.equal(isRestoredEnvironmentVariableAllowed("REGISTRY_URL", undefined, "https://registry.example.com"), true);
  assert.equal(isRestoredEnvironmentVariableAllowed("REGISTRY_URL", undefined, "https://u:p@registry.example.com"), false);
});

test("internal Orvlet bridge and state-file pointers are always stripped even when allowlisted", () => {
  const internal = {
    PATH: "/usr/bin",
    ORVLET_FOUNDATION_MODELS_STATE_FILE: "/Users/me/Library/Application Support/Orvlet/foundation-models-bridge-1.json",
    ORVLET_FOUNDATION_MODELS_BASE_URL: "http://127.0.0.1:18090/v1",
    ORVLET_CREDENTIAL_PASSPHRASE_FILE: "/Users/me/.pass",
    ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET: "/tmp/broker.sock",
    ORVLET_TERMINAL_HOST_DIR: "/tmp/orvlet-th-501-0123456789ab",
  };
  const { env, removedSecretNames } = filterInheritedEnvironment(internal, {
    inherit: "all",
    include: ["ORVLET_*"],
    secretAllowlist: ["ORVLET_*"],
  });
  assert.deepEqual(env, { PATH: "/usr/bin" });
  assert.ok(removedSecretNames.includes("ORVLET_FOUNDATION_MODELS_STATE_FILE"));
  assert.equal(
    isRestoredEnvironmentVariableAllowed("ORVLET_FOUNDATION_MODELS_STATE_FILE", { inherit: "all", secretAllowlist: ["ORVLET_*"] }),
    false,
  );
});
