// Row 2257: the hermetic-env scrubber and its canary. The canary corpus lists credential
// variable names real provider SDKs use; extend it when a new SDK appears — every entry
// (and the synthetic unlisted variants) must be removed, in any letter case.
// Run with: node --test tests/hermetic-env.row2257.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { isCredentialEnvName, scrubCredentialEnv, valueEmbedsPassword } from "../scripts/hermetic-env.mjs";

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL("../scripts/hermetic-env.mjs", import.meta.url));

const CANARY_CREDENTIAL_NAMES = [
  "OPENAI_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "HF_TOKEN",
  "HUGGING_FACE_HUB_TOKEN",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "COHERE_API_KEY",
  "DEEPSEEK_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "REPLICATE_API_TOKEN",
  "DASHSCOPE_API_KEY",
  "MOONSHOT_API_KEY",
  "ZHIPUAI_API_KEY",
  "MINIMAX_API_KEY",
  "VOYAGE_API_KEY",
  "JINA_API_KEY",
  "ELEVENLABS_API_KEY",
  "ASSEMBLYAI_API_KEY",
  "DEEPGRAM_API_KEY",
  "LANGSMITH_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITLAB_TOKEN",
  "NPM_TOKEN",
  "VAULT_TOKEN",
  "SENTRY_DSN",
  "SLACK_BOT_TOKEN",
  "DISCORD_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "SSH_AUTH_SOCK",
  "KUBECONFIG",
  "DOCKER_AUTH_CONFIG",
];

test("canary: every real provider-SDK credential name is removed, in mixed case too", () => {
  const env = {};
  for (const name of CANARY_CREDENTIAL_NAMES) {
    env[name] = "x";
    env[name.toLowerCase()] = "x";
  }
  env.PATH = "/usr/bin";
  const { env: cleaned, removed } = scrubCredentialEnv(env);
  for (const name of CANARY_CREDENTIAL_NAMES) {
    assert.ok(removed.includes(name), `${name} must be removed`);
    assert.ok(removed.includes(name.toLowerCase()), `${name.toLowerCase()} must be removed`);
    assert.equal(cleaned[name], undefined);
  }
  assert.equal(cleaned.PATH, "/usr/bin");
});

test("unlisted credential-shaped variants fail closed", () => {
  for (const name of [
    "ACME_LLM_API_KEY",
    "foo_access_token",
    "SERVICE_PASSWORD",
    "NewProviderSecret",
    "SOME_PRIVATE_KEY_PEM",
    "VendorApiKey",
    "MY_CREDENTIALS_FILE",
  ]) {
    assert.equal(isCredentialEnvName(name), true, `${name} should be credential-shaped`);
  }
});

test("ordinary run variables survive", () => {
  for (const name of [
    "PATH",
    "HOME",
    "ORVLET_PORT_BASE",
    "MAX_TOKENS",
    "TOKENIZERS_PARALLELISM",
    "HF_HUB_OFFLINE",
    "NODE_ENV",
    "CI",
    "ORVLET_OFFLINE_REHEARSAL",
  ]) {
    assert.equal(isCredentialEnvName(name), false, `${name} should survive`);
  }
});

test("password-embedding URLs are removed by value, plain URLs are not", () => {
  assert.equal(valueEmbedsPassword("postgres://user:hunter2@db.internal/app"), true);
  assert.equal(valueEmbedsPassword("https://api.example.com/v1"), false);
  assert.equal(valueEmbedsPassword("http://127.0.0.1:41000"), false);
  const { env: cleaned, removed } = scrubCredentialEnv({
    DATABASE_URL: "postgres://user:hunter2@db.internal/app",
    ORVLET_ENGINE_URL: "http://127.0.0.1:41000",
  });
  assert.deepEqual(removed, ["DATABASE_URL"]);
  assert.equal(cleaned.ORVLET_ENGINE_URL, "http://127.0.0.1:41000");
});

test("the wrapper runs the command without the credentials and names what it removed", async () => {
  const { stdout, stderr } = await exec(
    process.execPath,
    [CLI, "--", "/bin/sh", "-c", "echo key=${OPENAI_API_KEY-unset} secret=${SOME_PROVIDER_SECRET-unset} path-ok"],
    {
      env: {
        PATH: "/usr/bin:/bin",
        OPENAI_API_KEY: "sk-should-not-survive",
        SOME_PROVIDER_SECRET: "shh",
      },
    },
  );
  assert.match(stdout, /key=unset secret=unset path-ok/);
  assert.match(stderr, /removed 2 credential variable\(s\): OPENAI_API_KEY, SOME_PROVIDER_SECRET/);
  assert.doesNotMatch(stderr, /sk-should-not-survive|shh/, "values are never printed");
});

test("--print lists the credential names in the current environment", async () => {
  const { stdout } = await exec(process.execPath, [CLI, "--print"], {
    env: { PATH: "/usr/bin:/bin", ZZ_TEST_API_KEY: "1", PLAIN_SETTING: "x" },
  });
  assert.deepEqual(stdout.split("\n").filter(Boolean), ["ZZ_TEST_API_KEY"]);
});
