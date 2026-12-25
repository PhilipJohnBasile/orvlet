/**
 * Removal of secret-looking values from an imported MCP preset (specs/mcp-presets.md, "Secrets are
 * never stored in a preset"). Pure: every removed value is named in `secrets` (the preset's
 * `secretInputs`) for the user to enter when the preset is used.
 */

// Names that hold credentials. They err on the side of removing a value: a removed value is listed
// for the user to enter again.
const SECRET_HEADER = /auth|token|secret|passw(?:or)?d|credential|cookie|signature|key/iu;
const SECRET_URL_PARAM = /auth|token|secret|passw(?:or)?d|pwd|credential|cookie|signature|key|session|^sig$|^code$/iu;
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|KEY|CREDENTIAL|AUTH|COOKIE|SESSION|SIGNATURE/iu;
const SECRET_FLAG = /token|secret|passw(?:or)?d|credential|auth|cookie|signature|key/iu;
/** URLs inside free text (arguments, environment and header values). */
const URL_IN_TEXT = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>]+/gu;
/** Well-known access token shapes, wherever they appear. */
const TOKEN_SHAPE =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abeprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|[rs]k_(?:live|test)_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|ya29\.[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/gu;
const HTTP_SCHEME = /^(?:https?|wss?):\/\/$/iu;
const AUTH_SCHEME = /^(?:Bearer|Basic|Token|Bot|Key)\s+/iu;
/** A flag whose value is an HTTP header, such as `mcp-remote --header` or `curl -H`. */
function isHeaderFlag(flag: string): boolean {
  return flag === "-H" || /^--[\w-]*headers?$/iu.test(flag);
}

/** A value that names a placeholder rather than holding a secret. */
function isPlaceholderValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === "" || /^(Bearer\s+)?(\$\{[^{}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|<[^<>]+>)$/iu.test(trimmed);
}

function decodeName(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/gu, " "));
  } catch {
    return value;
  }
}

/** Empties secret-named `name=value` pairs of a query or fragment; other pairs stay as written. */
function scrubUrlParams(params: string, where: string, secrets: string[]): string {
  return params
    .split("&")
    .map((pair) => {
      const equals = pair.indexOf("=");
      if (equals < 0) return pair;
      const name = decodeName(pair.slice(0, equals));
      const value = pair.slice(equals + 1);
      if (!SECRET_URL_PARAM.test(name) || isPlaceholderValue(decodeName(value))) return pair;
      secrets.push(`URL parameter ${name}${where}`);
      return pair.slice(0, equals + 1);
    })
    .join("&");
}

/**
 * Removes the credentials a URL can carry: a password (or, for http/ws, a bare user name, which is
 * how tokens are commonly embedded), and secret-named query and fragment parameters.
 */
function scrubUrl(raw: string, where: string, secrets: string[]): string {
  const parts = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/su.exec(raw);
  if (!parts) return raw;
  const scheme = parts[1]!;
  let authority = parts[2]!;
  const rest = parts[3]!;
  const at = authority.lastIndexOf("@");
  if (at >= 0) {
    const userInfo = authority.slice(0, at);
    const host = authority.slice(at + 1);
    const colon = userInfo.indexOf(":");
    if (colon >= 0) {
      const password = userInfo.slice(colon + 1);
      if (!isPlaceholderValue(decodeName(password))) {
        authority = `${userInfo.slice(0, colon)}:<password>@${host}`;
        secrets.push(`URL password${where}`);
      }
    } else if (HTTP_SCHEME.test(scheme) && !isPlaceholderValue(decodeName(userInfo))) {
      authority = `<user>@${host}`;
      secrets.push(`URL user name${where}`);
    }
  }
  const hashIndex = rest.indexOf("#");
  const beforeHash = hashIndex >= 0 ? rest.slice(0, hashIndex) : rest;
  const queryIndex = beforeHash.indexOf("?");
  let scrubbed =
    queryIndex >= 0
      ? `${beforeHash.slice(0, queryIndex + 1)}${scrubUrlParams(beforeHash.slice(queryIndex + 1), where, secrets)}`
      : beforeHash;
  if (hashIndex >= 0) scrubbed += `#${scrubUrlParams(rest.slice(hashIndex + 1), where, secrets)}`;
  return `${scheme}${authority}${scrubbed}`;
}

function scrubTokens(text: string, where: string, secrets: string[]): string {
  return text.replace(TOKEN_SHAPE, (token) => {
    // An `sk-` token mixes upper case and digits; a lower-case npm package name never does.
    if (token.startsWith("sk-") && !(/[A-Z]/u.test(token) && /\d/u.test(token))) return token;
    secrets.push(`access token${where}`);
    return "<access token>";
  });
}

/** Credentials inside free text: URLs with credentials and well-known access tokens. */
function scrubText(text: string, where: string, secrets: string[]): string {
  return scrubTokens(
    text.replace(URL_IN_TEXT, (url) => scrubUrl(url, where, secrets)),
    where,
    secrets,
  );
}

function stripSecretRecord(
  record: Record<string, string> | undefined,
  isSecretName: (name: string) => boolean,
  label: string,
  secrets: string[],
): Record<string, string> | undefined {
  if (!record) return undefined;
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(record)) {
    if (isSecretName(name) && !isPlaceholderValue(value)) {
      result[name] = "";
      secrets.push(`${label} ${name}`);
    } else {
      result[name] = scrubText(value, ` in ${label} ${name}`, secrets);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * One argument that is not the value of a credential flag: a header (`Name: value`, as mcp-remote's
 * `--header` takes it), an environment assignment (`NAME=value`, as `docker run -e` takes it), or text
 * that may contain URLs and access tokens.
 */
function scrubArgument(arg: string, secrets: string[], afterHeaderFlag = false): string {
  const header = /^([A-Za-z0-9_-]+)(\s*:\s*)(.*)$/su.exec(arg);
  // `Name: value` is a header after a header flag, or when written with a space after the colon;
  // `keycloak:26` or `localhost:8080` alone is not.
  const isHeader = header !== null && (afterHeaderFlag || /:\s/u.test(header[2]!)) && !header[3]!.startsWith("//");
  if (header && isHeader && SECRET_HEADER.test(header[1]!)) {
    const [, name, separator, value] = header;
    if (isPlaceholderValue(value!)) return arg;
    const scheme = AUTH_SCHEME.exec(value!)?.[0] ?? "";
    secrets.push(`header ${name} in the arguments`);
    return `${name}${separator}${scheme}<${name}>`;
  }
  const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/su.exec(arg);
  if (assignment && SECRET_ENV.test(assignment[1]!)) {
    const [, name, value] = assignment;
    if (isPlaceholderValue(value!)) return arg;
    secrets.push(`${name} in the arguments`);
    return `${name}=<${name}>`;
  }
  return scrubText(arg, " in the arguments", secrets);
}

/** Arguments of a command server with credentials replaced by `<name>` placeholders. */
export function stripSecretArgs(args: string[] | undefined, secrets: string[]): string[] | undefined {
  if (!args) return undefined;
  const result = [...args];
  for (let index = 0; index < result.length; index += 1) {
    const arg = result[index]!;
    const inline = /^(--?[A-Za-z0-9][\w.-]*)=(.*)$/su.exec(arg);
    if (inline) {
      const [, flag, value] = inline;
      if (SECRET_FLAG.test(flag!)) {
        if (!isPlaceholderValue(value!)) {
          const label = flag!.replace(/^-+/u, "");
          result[index] = `${flag}=<${label}>`;
          secrets.push(`argument ${flag}`);
        }
      } else {
        result[index] = `${flag}=${scrubArgument(value!, secrets, isHeaderFlag(flag!))}`;
      }
      continue;
    }
    const next = result[index + 1];
    if (/^--?[A-Za-z]/u.test(arg) && SECRET_FLAG.test(arg) && next !== undefined && !next.startsWith("-")) {
      if (!isPlaceholderValue(next)) {
        result[index + 1] = `<${arg.replace(/^-+/u, "")}>`;
        secrets.push(`argument ${arg}`);
      }
      index += 1;
      continue;
    }
    const previous = index > 0 ? args[index - 1]! : "";
    result[index] = scrubArgument(arg, secrets, isHeaderFlag(previous));
  }
  return result;
}

/** Environment variables of a command server; credential values become empty. */
export function stripSecretEnv(
  env: Record<string, string> | undefined,
  secrets: string[],
): Record<string, string> | undefined {
  return stripSecretRecord(env, (name) => SECRET_ENV.test(name), "environment variable", secrets);
}

/** Headers of a URL server; credential values become empty. */
export function stripSecretHeaders(
  headers: Record<string, string> | undefined,
  secrets: string[],
): Record<string, string> | undefined {
  return stripSecretRecord(headers, (name) => SECRET_HEADER.test(name), "header", secrets);
}

/** A validated server URL with secret-named query and fragment parameters and access tokens removed. */
export function scrubServerUrl(raw: string, secrets: string[]): string {
  return scrubTokens(scrubUrl(raw, "", secrets), " in the URL", secrets);
}
