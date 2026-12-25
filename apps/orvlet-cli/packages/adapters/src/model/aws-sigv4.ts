// AWS Signature Version 4 request signing with node:crypto
// (specs/cloud-provider-credentials.md, "AWS credentials").

import { createHash, createHmac } from "node:crypto";

export interface AwsSigningCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface AwsSignInput {
  readonly method: string;
  readonly url: URL;
  /** Request headers; names are compared case-insensitively. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | Uint8Array | undefined;
  readonly region: string;
  readonly service: string;
  readonly credentials: AwsSigningCredentials;
  /** Signing time; defaults to now. */
  readonly date?: Date;
  /**
   * Services other than S3 sign each path segment URI-encoded a second time. Tests of the
   * published vectors that use raw paths set this to false.
   */
  readonly doubleEncodePath?: boolean;
  /** Headers to sign besides `host`, `content-type` and every `x-amz-*` header. */
  readonly extraSignedHeaders?: readonly string[];
}

export interface AwsSignedRequest {
  /** The headers to send: the input headers plus `x-amz-date`, the session token and `authorization`. */
  readonly headers: Record<string, string>;
  /** For diagnostics and tests only; contains no secret. */
  readonly canonicalRequest: string;
  readonly stringToSign: string;
  readonly signature: string;
}

const ALGORITHM = "AWS4-HMAC-SHA256";

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/** RFC 3986 encoding as SigV4 requires: unreserved characters stay, everything else is %XX. */
export function awsUriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** `YYYYMMDDTHHMMSSZ` */
export function formatAmzDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function canonicalPath(pathname: string, doubleEncode: boolean): string {
  if (!pathname || pathname === "/") return "/";
  return pathname
    .split("/")
    .map((segment) => (doubleEncode ? awsUriEncode(segment) : segment))
    .join("/");
}

function canonicalQuery(url: URL): string {
  const pairs: Array<[string, string]> = [];
  for (const [name, value] of url.searchParams) pairs.push([awsUriEncode(name), awsUriEncode(value)]);
  pairs.sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
  return pairs.map(([name, value]) => `${name}=${value}`).join("&");
}

function hostOf(url: URL): string {
  const defaultPort = url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "";
  return url.port && url.port !== defaultPort ? `${url.hostname}:${url.port}` : url.hostname;
}

/**
 * Signs a request. The canonical request covers the method, the path, the sorted query string,
 * `host`, `content-type`, every `x-amz-*` header (plus `extraSignedHeaders`) and the SHA-256 of the
 * body.
 */
export function signAwsRequest(input: AwsSignInput): AwsSignedRequest {
  const date = input.date ?? new Date();
  const amzDate = formatAmzDate(date);
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers)) {
    const lower = name.toLowerCase();
    // A previous signature or date is replaced, never signed.
    if (lower === "authorization" || lower === "x-amz-date" || lower === "x-amz-security-token") continue;
    headers[name] = value;
  }
  headers["x-amz-date"] = amzDate;
  if (input.credentials.sessionToken) headers["x-amz-security-token"] = input.credentials.sessionToken;

  const signed = new Map<string, string>();
  signed.set("host", hostOf(input.url));
  const extra = new Set((input.extraSignedHeaders ?? []).map((name) => name.toLowerCase()));
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === "host") continue;
    if (lower === "content-type" || lower.startsWith("x-amz-") || extra.has(lower)) {
      signed.set(lower, value.trim().replace(/\s+/g, " "));
    }
  }
  const signedNames = [...signed.keys()].sort();
  const canonicalHeaders = signedNames.map((name) => `${name}:${signed.get(name)}\n`).join("");
  const signedHeaders = signedNames.join(";");
  const payloadHash = sha256Hex(input.body ?? "");
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalPath(input.url.pathname, input.doubleEncodePath ?? true),
    canonicalQuery(input.url),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${input.credentials.secretAccessKey}`, day), input.region), input.service),
    "aws4_request",
  );
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
  headers.authorization =
    `${ALGORITHM} Credential=${input.credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers, canonicalRequest, stringToSign, signature };
}
