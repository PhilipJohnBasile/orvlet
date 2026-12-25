// Credential masking for sandboxed commands (specs/command-sandbox.md, "Credential masking"; ledger
// row 1809): real sandbox-exec runs through the execution adapter (macOS only), plus the pure
// masking and the environment filter.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/credential-masking-seatbelt-row1809.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { ExecutionRequest, ExecutionResult } from "@orvlet/contracts";
import {
  MASKED_JWT_SENTINEL,
  MASKED_SENTINEL,
  maskCredentialContent,
  maskedFileEntryProblem,
  mergeMaskedFileEntries,
} from "@orvlet/shared/credential-masking";
import { commandSandboxPolicySchema } from "@orvlet/shared/command-sandbox";
import { filterInheritedEnvironment, isOrvletOwnedSecretVariable } from "@orvlet/shared/shell-environment";
import { NodeExecutionAdapter } from "../../src/exec/node-execution-adapter.ts";

const supported = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const skip = supported ? false : "macOS sandbox-exec is not available";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyIsInJvbGUiOiJhZG1pbiJ9.c2lnbmF0dXJlLXZhbHVlLTEyMw";
const FILE = `[default]\naws_access_key_id = AKIAIOSFODNN7EXAMPLE\naws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\nid_token = ${JWT}\nregion = us-east-1\n`;

let base: string;
let ws: string;
let credentials: string;
let whole: string;
let adapter: NodeExecutionAdapter;

before(async () => {
  if (!supported) return;
  base = await mkdtemp(join(tmpdir(), "orvlet-mask-"));
  ws = join(base, "ws");
  await mkdir(ws, { recursive: true });
  credentials = join(base, "credentials");
  whole = join(base, "token.txt");
  await writeFile(credentials, FILE);
  await writeFile(whole, "ghp_realsecrettokenvalue\n");
  adapter = new NodeExecutionAdapter({ outputRootDir: join(base, "exec")});
});

after(async () => {
  if (!supported) return;
  await adapter.close?.();
  await rm(base, { recursive: true, force: true });
});

function run(command: string): Promise<ExecutionResult> {
  const request: ExecutionRequest = {
    command: { mode: "shell", command, shellProfile: "posix-bash" },
    cwd: ws,
    timeoutMs: 60_000,
    outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
    sandbox: {
      enabled: true,
      enforcement: { mode: "workspace-write", network: "off", workspaceRoot: ws },
      maskedFiles: [
        { path: credentials, spans: ["AKIA[0-9A-Z]{16}", "aws_secret_access_key = \\S+"] },
        { path: whole },
      ],
    },
  };
  return adapter.run(request);
}

const out = (result: ExecutionResult) => `${result.stdout.text}\n${result.stderr.text}`;
const copyOf = (original: string) =>
  `"$(${JSON.stringify(process.execPath)} -e 'const m=JSON.parse(process.env.ORVLET_MASKED_FILES);process.stdout.write(m[process.argv[1]])' ${original})"`;

test("masking: spans, JWT-awareness and whole-file sentinel", () => {
  const masked = maskCredentialContent(FILE, ["AKIA[0-9A-Z]{16}", "aws_secret_access_key = \\S+"]);
  assert.doesNotMatch(masked, /AKIAIOSFODNN7EXAMPLE|wJalrXUtnFEMI|user-123|c2lnbmF0dXJl/u);
  assert.match(masked, new RegExp(MASKED_SENTINEL, "u"));
  assert.match(masked, new RegExp(MASKED_JWT_SENTINEL.replaceAll(".", "\\."), "u"));
  assert.match(masked, /region = us-east-1/u, "text outside the spans is kept");
  assert.equal(MASKED_JWT_SENTINEL.split(".").length, 3, "the token keeps the three-part shape");
  assert.equal(maskCredentialContent(FILE, undefined), `${MASKED_SENTINEL}\n`);
  assert.equal(maskCredentialContent("x".repeat(2 * 1024 * 1024), ["x"]), `${MASKED_SENTINEL}\n`, "too large: whole file");
});

test("entries are validated and merged", () => {
  assert.equal(maskedFileEntryProblem({ path: "~/.aws/credentials" }), undefined);
  assert.match(maskedFileEntryProblem({ path: "~/.aws/*" }) ?? "", /exactly/u);
  assert.match(maskedFileEntryProblem({ path: "/x", spans: ["("] }) ?? "", /valid regular expression/u);
  assert.deepEqual(mergeMaskedFileEntries([{ path: "~/a", spans: ["x"] }, { path: "/h/a", spans: ["y"] }], "/h"), [{ path: "/h/a", spans: ["x", "y"] }]);
  assert.deepEqual(mergeMaskedFileEntries([{ path: "/h/a", spans: ["x"] }, { path: "/h/a" }], "/h"), [{ path: "/h/a" }]);
  const policy = { mode: "workspace-write", network: "off", autoApprove: false };
  assert.equal(commandSandboxPolicySchema.safeParse({ ...policy, maskedFiles: [{ path: "/a/b" }] }).success, true);
  assert.equal(commandSandboxPolicySchema.safeParse({ ...policy, maskedFiles: [{ path: "relative" }] }).success, false);
});

test("Orvlet strips its own provider keys from agent subprocess environments, even when allowlisted", () => {
  const source = {
    PATH: "/usr/bin",
    ORVLET_API_KEY: "sk-test",
    ORVLET_PROVIDER_TOKEN: "t",
    ORVLET_COMMAND_SANDBOX: "workspace-write",
    SOME_VAR: "orvlet-agent-0123456789",
    GITHUB_TOKEN: "ghp_x",
  };
  const strict = filterInheritedEnvironment(source, undefined);
  assert.deepEqual(Object.keys(strict.env).sort(), ["ORVLET_COMMAND_SANDBOX", "PATH"]);
  const allowed = filterInheritedEnvironment(source, { inherit: "all", include: ["ORVLET_*"], exclude: [], secretAllowlist: ["ORVLET_*", "GITHUB_TOKEN", "SOME_VAR"] });
  assert.equal(allowed.env.GITHUB_TOKEN, "ghp_x", "the user's own allowlisted secret still passes");
  assert.equal(allowed.env.ORVLET_API_KEY, undefined);
  assert.equal(allowed.env.ORVLET_PROVIDER_TOKEN, undefined);
  assert.equal(allowed.env.SOME_VAR, undefined);
  assert.equal(isOrvletOwnedSecretVariable("ORVLET_COMMAND_SANDBOX", "workspace-write"), false);
});

test("a sandboxed command cannot read the real credential files and gets masked copies", { skip }, async () => {
  const direct = await run(`cat '${credentials}'; cat '${whole}'`);
  assert.notEqual(direct.exitCode, 0, out(direct));
  assert.match(out(direct), /Operation not permitted/iu);
  assert.doesNotMatch(out(direct), /AKIAIOSFODNN7EXAMPLE|ghp_realsecret/u);

  const copies = await run(`cat ${copyOf(credentials)}; cat ${copyOf(whole)}`);
  assert.equal(copies.exitCode, 0, out(copies));
  assert.match(out(copies), /region = us-east-1/u);
  assert.match(out(copies), /orvlet-masked-credential/u);
  assert.match(out(copies), /eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0\./u);
  assert.doesNotMatch(out(copies), /AKIAIOSFODNN7EXAMPLE|wJalrXUtnFEMI|ghp_realsecret|user-123|c2lnbmF0dXJl/u);
});

test("the masked copies are removed when the command ends", { skip }, async () => {
  const result = await run("printenv ORVLET_MASKED_FILES");
  const mapping = JSON.parse(result.stdout.text.trim()) as Record<string, string>;
  const copy = Object.values(mapping)[0]!;
  assert.match(copy, /orvlet-masked-/u);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await assert.rejects(stat(copy), /ENOENT/u);
});
