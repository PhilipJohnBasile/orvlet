// AWS STS AssumeRole for explicitly configured shared-profile chains
// (specs/cloud-provider-credentials.md, "AWS credentials").
//
// The profile names the source profile and role. Credentials stay in the Local Host, STS is called
// only while resolving that selected provider source, and neither the role credentials nor the
// request signature are logged or persisted here.

import { createHash, createHmac } from "node:crypto";
import type { AwsCredentials } from "./awsCredentials.js";

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const ALGORITHM = "AWS4-HMAC-SHA256";

export interface AwsRoleAssumptionInput {
  readonly roleArn: string;
  readonly roleSessionName?: string;
  readonly durationSeconds?: number;
  readonly externalId?: string;
  readonly region: string;
  readonly credentials: AwsCredentials;
  readonly fetch: typeof globalThis.fetch;
  /** Test seam. Production always uses the regional AWS STS endpoint. */
  readonly endpoint?: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key: string | Buffer, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

function amzDate(date: Date): string {
  return date.toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}/u, "");
}

function stsEndpoint(region: string, partition: string): string {
  const dnsSuffix = partition === "aws-cn" ? "amazonaws.com.cn" : "amazonaws.com";
  return `https://sts.${region}.${dnsSuffix}`;
}

function xmlValue(xml: string, name: string): string | undefined {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`<${escapedName}>([^<]*)</${escapedName}>`, "u").exec(xml);
  if (!match) return undefined;
  return match[1]!
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, "&");
}

async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("response-too-large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

function signedHeaders(input: {
  readonly url: URL;
  readonly body: string;
  readonly region: string;
  readonly credentials: AwsCredentials;
  readonly date: Date;
}): Record<string, string> {
  const date = amzDate(input.date);
  const day = date.slice(0, 8);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded; charset=utf-8",
    host: input.url.host,
    "x-amz-date": date,
  };
  if (input.credentials.sessionToken) headers["x-amz-security-token"] = input.credentials.sessionToken;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((name) => `${name}:${headers[name]!.trim().replace(/\s+/gu, " ")}\n`).join("");
  const canonicalRequest = ["POST", input.url.pathname || "/", "", canonicalHeaders, names.join(";"), sha256(input.body)].join("\n");
  const scope = `${day}/${input.region}/sts/aws4_request`;
  const stringToSign = [ALGORITHM, date, scope, sha256(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${input.credentials.secretAccessKey}`, day), input.region), "sts"), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
  headers.authorization =
    `${ALGORITHM} Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  return headers;
}

/** Requests temporary role credentials for one explicit AWS shared-profile role. */
export async function assumeAwsRole(input: AwsRoleAssumptionInput): Promise<AwsCredentials> {
  const roleArn = /^arn:(aws|aws-us-gov|aws-cn):iam::\d{12}:role\/.+$/u.exec(input.roleArn);
  if (!roleArn) {
    throw new Error("The AWS role profile has an invalid role_arn.");
  }
  if (!/^[a-z0-9-]+$/u.test(input.region)) throw new Error("The AWS role profile has an invalid STS region.");
  if (
    (roleArn[1] === "aws-cn" && !input.region.startsWith("cn-")) ||
    (roleArn[1] === "aws-us-gov" && !input.region.startsWith("us-gov-")) ||
    (roleArn[1] === "aws" && (input.region.startsWith("cn-") || input.region.startsWith("us-gov-")))
  ) {
    throw new Error("The AWS role profile region does not match the role ARN partition.");
  }
  const maxDuration = input.credentials.sessionToken || input.credentials.expiresAt !== undefined ? 3_600 : 43_200;
  if (
    input.durationSeconds !== undefined &&
    (!Number.isInteger(input.durationSeconds) || input.durationSeconds < 900 || input.durationSeconds > maxDuration)
  ) {
    throw new Error(`The AWS role profile duration_seconds must be between 900 and ${maxDuration}.`);
  }
  const endpoint = new URL(input.endpoint ?? stsEndpoint(input.region, roleArn[1]!));
  const loopback = endpoint.hostname === "localhost" || endpoint.hostname === "127.0.0.1" || endpoint.hostname === "[::1]";
  if (input.endpoint !== undefined && !loopback) {
    throw new Error("The AWS STS endpoint override is available only for loopback tests.");
  }
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)) {
    throw new Error("The AWS STS endpoint must use HTTPS.");
  }
  const form = new URLSearchParams({
    Action: "AssumeRole",
    Version: "2011-06-15",
    RoleArn: input.roleArn,
    RoleSessionName: input.roleSessionName || "orvlet",
    ...(input.durationSeconds === undefined ? {} : { DurationSeconds: String(input.durationSeconds) }),
    ...(input.externalId ? { ExternalId: input.externalId } : {}),
  }).toString();
  let response: Response;
  try {
    response = await input.fetch(endpoint, {
      method: "POST",
      headers: signedHeaders({ url: endpoint, body: form, region: input.region, credentials: input.credentials, date: new Date() }),
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new Error(`The AWS STS endpoint in ${input.region} could not be reached.`);
  }
  if (!response.ok) {
    const status = response.status;
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`AWS STS AssumeRole failed with HTTP ${status}.`);
  }
  let xml: string;
  try {
    xml = await boundedText(response);
  } catch {
    throw new Error("AWS STS returned an invalid AssumeRole response.");
  }
  if (!xml.includes("<AssumeRoleResult")) throw new Error("AWS STS returned an invalid AssumeRole response.");
  const accessKeyId = xmlValue(xml, "AccessKeyId");
  const secretAccessKey = xmlValue(xml, "SecretAccessKey");
  const sessionToken = xmlValue(xml, "SessionToken");
  const expirationText = xmlValue(xml, "Expiration");
  const expiresAt = expirationText ? Date.parse(expirationText) : Number.NaN;
  if (!accessKeyId || !secretAccessKey || !sessionToken || !Number.isFinite(expiresAt)) {
    throw new Error("AWS STS returned incomplete AssumeRole credentials.");
  }
  return { accessKeyId, secretAccessKey, sessionToken, expiresAt };
}
