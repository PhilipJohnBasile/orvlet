import { assumeAwsRole } from "./awsRoleAssumption.js";
// AWS credentials for Bedrock providers (specs/cloud-provider-credentials.md, "AWS credentials").
//
// Reads the user's AWS shared files, the AWS CLI's SSO token cache and `credential_process`, as the
// user chose in the provider settings. Nothing read here is written anywhere; secrets never reach a
// log line or an error message.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CredentialSourceError, runCredentialCommand } from "./credentialCommand.js";

export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  /** Epoch milliseconds; absent for long-term keys. */
  readonly expiresAt?: number;
}

export interface AwsCredentialEnvironment {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly fetch: typeof globalThis.fetch;
  /** The IAM Identity Center portal of a region; overridden by tests only. */
  readonly ssoPortalUrl?: (region: string) => string;
  readonly now?: () => number;
  /** Test-only regional loopback STS endpoint; absent in production. */
  readonly stsEndpointUrl?: (region: string) => string;
}

const CREDENTIAL_PROCESS_TIMEOUT_MS = 30_000;
const SSO_REQUEST_TIMEOUT_MS = 15_000;

type IniSections = Map<string, Map<string, string>>;

/** Parses an AWS shared config or credentials file (INI with `key = value`, `#`/`;` comments). */
export function parseAwsIni(text: string): IniSections {
  const sections: IniSections = new Map();
  let current: Map<string, string> | undefined;
  let lastKey: string | undefined;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/^﻿/u, "");
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    const header = /^\[([^\]]+)\]$/u.exec(trimmed);
    if (header) {
      const name = header[1]!.trim().replace(/\s+/gu, " ");
      current = sections.get(name) ?? new Map();
      sections.set(name, current);
      lastKey = undefined;
      continue;
    }
    if (!current) continue;
    // An indented line continues the previous value (nested settings such as s3 = …).
    if (/^\s/u.test(line) && lastKey) {
      continue;
    }
    const separator = trimmed.indexOf("=");
    if (separator <= 0) continue;
    const key = trimmed.slice(0, separator).trim().toLowerCase();
    const value = trimmed.slice(separator + 1).trim();
    current.set(key, value);
    lastKey = key;
  }
  return sections;
}

/**
 * Splits a `credential_process` value into an argv the way a POSIX shell splits words (single and
 * double quotes, backslash escapes), without expanding anything. Nothing is run through a shell.
 */
export function splitCommandLine(text: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else word += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = undefined;
      else if (char === "\\" && index + 1 < text.length && '"\\$`'.includes(text[index + 1]!)) {
        word += text[index + 1];
        index += 1;
      } else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
    } else if (char === "\\" && index + 1 < text.length) {
      word += text[index + 1];
      index += 1;
      inWord = true;
    } else if (/\s/u.test(char)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += char;
      inWord = true;
    }
  }
  if (quote) throw new CredentialSourceError("The AWS credential_process has an unterminated quote.");
  if (inWord) words.push(word);
  return words;
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CredentialSourceError(`The AWS file ${path} could not be read.`);
  }
}

function staticKeys(section: Map<string, string> | undefined): AwsCredentials | undefined {
  const accessKeyId = section?.get("aws_access_key_id");
  const secretAccessKey = section?.get("aws_secret_access_key");
  if (!accessKeyId || !secretAccessKey) return undefined;
  const sessionToken = section?.get("aws_session_token");
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

function parseProcessOutput(output: string): AwsCredentials {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new CredentialSourceError("The AWS credential_process did not print JSON credentials.");
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    record.Version !== 1 ||
    typeof record.AccessKeyId !== "string" ||
    typeof record.SecretAccessKey !== "string" ||
    !record.AccessKeyId ||
    !record.SecretAccessKey
  ) {
    throw new CredentialSourceError(
      "The AWS credential_process printed JSON without Version 1, AccessKeyId and SecretAccessKey.",
    );
  }
  const expiresAt = typeof record.Expiration === "string" ? Date.parse(record.Expiration) : Number.NaN;
  return {
    accessKeyId: record.AccessKeyId,
    secretAccessKey: record.SecretAccessKey,
    ...(typeof record.SessionToken === "string" && record.SessionToken ? { sessionToken: record.SessionToken } : {}),
    ...(Number.isFinite(expiresAt) ? { expiresAt } : {}),
  };
}

async function ssoCredentials(
  profileName: string,
  profile: Map<string, string>,
  config: IniSections,
  environment: AwsCredentialEnvironment,
): Promise<AwsCredentials> {
  const loginHint = `Run \`aws sso login --profile ${profileName}\` and try again.`;
  const sessionName = profile.get("sso_session");
  const session = sessionName ? config.get(`sso-session ${sessionName}`) : undefined;
  if (sessionName && !session) {
    throw new CredentialSourceError(`AWS profile '${profileName}' names sso_session '${sessionName}', which the AWS config file does not define.`);
  }
  const startUrl = session?.get("sso_start_url") ?? profile.get("sso_start_url");
  const region = session?.get("sso_region") ?? profile.get("sso_region");
  const accountId = profile.get("sso_account_id");
  const roleName = profile.get("sso_role_name");
  if (!startUrl || !region || !accountId || !roleName) {
    throw new CredentialSourceError(
      `AWS profile '${profileName}' is missing sso_start_url, sso_region, sso_account_id or sso_role_name.`,
    );
  }
  const cacheKey = createHash("sha1").update(sessionName ?? startUrl).digest("hex");
  const cachePath = join(environment.homeDir, ".aws", "sso", "cache", `${cacheKey}.json`);
  const cached = await readOptional(cachePath);
  if (!cached) throw new CredentialSourceError(`No AWS SSO login was found for profile '${profileName}'. ${loginHint}`);
  let token: { accessToken?: unknown; expiresAt?: unknown };
  try {
    token = JSON.parse(cached) as typeof token;
  } catch {
    throw new CredentialSourceError(`The AWS SSO login for profile '${profileName}' could not be read. ${loginHint}`);
  }
  const now = environment.now?.() ?? Date.now();
  const expiresAt = typeof token.expiresAt === "string" ? Date.parse(token.expiresAt) : Number.NaN;
  if (typeof token.accessToken !== "string" || !token.accessToken || !Number.isFinite(expiresAt) || expiresAt <= now) {
    throw new CredentialSourceError(`The AWS SSO login for profile '${profileName}' has expired. ${loginHint}`);
  }
  const portal = environment.ssoPortalUrl?.(region) ?? `https://portal.sso.${region}.amazonaws.com`;
  const url = new URL("/federation/credentials", portal);
  url.searchParams.set("account_id", accountId);
  url.searchParams.set("role_name", roleName);
  let response: Response;
  try {
    response = await environment.fetch(url, {
      headers: { "x-amz-sso_bearer_token": token.accessToken, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(SSO_REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new CredentialSourceError(`The AWS SSO portal in ${region} could not be reached.`);
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => undefined);
    throw new CredentialSourceError(`The AWS SSO login for profile '${profileName}' was rejected. ${loginHint}`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new CredentialSourceError(`The AWS SSO portal returned HTTP ${response.status}.`);
  }
  const body = (await response.json().catch(() => undefined)) as
    | { roleCredentials?: { accessKeyId?: unknown; secretAccessKey?: unknown; sessionToken?: unknown; expiration?: unknown } }
    | undefined;
  const role = body?.roleCredentials;
  if (typeof role?.accessKeyId !== "string" || typeof role.secretAccessKey !== "string" || !role.accessKeyId || !role.secretAccessKey) {
    throw new CredentialSourceError("The AWS SSO portal returned no role credentials.");
  }
  return {
    accessKeyId: role.accessKeyId,
    secretAccessKey: role.secretAccessKey,
    ...(typeof role.sessionToken === "string" && role.sessionToken ? { sessionToken: role.sessionToken } : {}),
    ...(typeof role.expiration === "number" ? { expiresAt: role.expiration } : {}),
  };
}

/** Credentials of a named profile in the AWS shared files. */
export async function resolveAwsProfileCredentials(
  profileName: string,
  environment: AwsCredentialEnvironment,
  visited: ReadonlySet<string> = new Set(),
): Promise<AwsCredentials> {
  if (visited.has(profileName)) throw new CredentialSourceError(`AWS source_profile contains a cycle at profile '${profileName}'.`);
  if (visited.size >= 8) throw new CredentialSourceError("The AWS source_profile chain exceeds eight profiles.");
  const chain = new Set(visited).add(profileName);
  const configPath = environment.env.AWS_CONFIG_FILE || join(environment.homeDir, ".aws", "config");
  const credentialsPath =
    environment.env.AWS_SHARED_CREDENTIALS_FILE || join(environment.homeDir, ".aws", "credentials");
  const [configText, credentialsText] = await Promise.all([readOptional(configPath), readOptional(credentialsPath)]);
  const config = parseAwsIni(configText ?? "");
  const credentials = parseAwsIni(credentialsText ?? "");
  const profile = config.get(profileName === "default" ? "default" : `profile ${profileName}`) ??
    (profileName === "default" ? config.get("profile default") : undefined);
  const credentialsSection = credentials.get(profileName);
  if (!profile && !credentialsSection) {
    throw new CredentialSourceError(
      `AWS profile '${profileName}' was not found in ${configPath} or ${credentialsPath}.`,
    );
  }
  if (profile?.has("role_arn") || credentialsSection?.has("role_arn")) {
    const roleArn = credentialsSection?.get("role_arn") ?? profile?.get("role_arn");
    const sourceProfile = credentialsSection?.get("source_profile") ?? profile?.get("source_profile");
    if (roleArn && sourceProfile && !profile?.has("web_identity_token_file") && !credentialsSection?.has("web_identity_token_file")) {
      const source = await resolveAwsProfileCredentials(sourceProfile, environment, chain);
      const region = profile?.get("region") ?? environment.env.AWS_REGION ?? environment.env.AWS_DEFAULT_REGION ?? "us-east-1";
      const duration = credentialsSection?.get("duration_seconds") ?? profile?.get("duration_seconds");
      try {
        return await assumeAwsRole({ roleArn, credentials: source, region, fetch: environment.fetch,
          roleSessionName: credentialsSection?.get("role_session_name") ?? profile?.get("role_session_name"),
          durationSeconds: duration === undefined ? undefined : Number(duration),
          externalId: credentialsSection?.get("external_id") ?? profile?.get("external_id"),
          endpoint: environment.stsEndpointUrl?.(region),
        });
      } catch (error) {
        throw new CredentialSourceError(error instanceof Error ? error.message : "AWS role assumption failed.");
      }
    }
    throw new CredentialSourceError(
      `AWS profile '${profileName}' assumes a role, which Orvlet does not support. Use credential_process (for example \`aws configure export-credentials --profile ${profileName} --format process\`) or an SSO profile.`,
    );
  }
  if (profile && (profile.has("sso_session") || profile.has("sso_start_url"))) {
    return ssoCredentials(profileName, profile, config, environment);
  }
  const processCommand = credentialsSection?.get("credential_process") ?? profile?.get("credential_process");
  if (processCommand) {
    const argv = splitCommandLine(processCommand);
    if (argv.length === 0) throw new CredentialSourceError("The AWS credential_process is empty.");
    const output = await runCredentialCommand({
      argv,
      timeoutMs: CREDENTIAL_PROCESS_TIMEOUT_MS,
      env: environment.env,
      cwd: environment.homeDir,
      label: "The AWS credential_process",
    });
    return parseProcessOutput(output);
  }
  const keys = staticKeys(credentialsSection) ?? staticKeys(profile);
  if (keys) return keys;
  throw new CredentialSourceError(
    `AWS profile '${profileName}' has no access keys, SSO settings or credential_process.`,
  );
}

/** `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN` of the Host's environment. */
export function resolveAwsEnvironmentCredentials(env: NodeJS.ProcessEnv): AwsCredentials {
  const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new CredentialSourceError(
      "AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are not set in Orvlet's environment. An app started from the Dock does not see variables set in a shell; use a profile or stored keys instead.",
    );
  }
  const sessionToken = env.AWS_SESSION_TOKEN?.trim();
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

/** Keys pasted into the provider card, stored as `ACCESS_KEY_ID:SECRET_ACCESS_KEY[:SESSION_TOKEN]`. */
export function parseStoredAwsKeys(value: string | undefined): AwsCredentials {
  const parts = (value ?? "").trim().split(":");
  const [accessKeyId, secretAccessKey, ...token] = parts;
  if (!accessKeyId || !secretAccessKey || parts.length > 3) {
    throw new CredentialSourceError("The stored AWS keys are incomplete. Enter the access key ID and secret access key again.");
  }
  const sessionToken = token.join(":");
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}
