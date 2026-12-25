import { StringDecoder } from "node:string_decoder";
import iconv from "iconv-lite";

const PYTHON_UTF8_ENV_PATCH = {
  PYTHONIOENCODING: "utf-8",
  PYTHONUTF8: "1",
} as const;

type Utf8BufferAnalysis = {
  hasNonAscii: boolean;
  incomplete: boolean;
  valid: boolean;
};

function getEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  _platform: NodeJS.Platform,
): string | undefined {
  return env[key];
}

function setEnvKey(
  env: Record<string, string>,
  key: string,
  value: string,
  _platform: NodeJS.Platform,
): void {
  env[key] = value;
}

function isUtf8Locale(value: string | undefined): boolean {
  return /utf-?8/i.test(value ?? "");
}

function isMissingOrCLocale(value: string | undefined): boolean {
  const normalized = (value ?? "").trim().toUpperCase();
  return normalized === "" || normalized === "C" || normalized === "POSIX";
}

function resolveFallbackUtf8Locale(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  const inheritedUtf8Locale = [
    getEnvValue(env, "LC_ALL", platform),
    getEnvValue(env, "LC_CTYPE", platform),
    getEnvValue(env, "LANG", platform),
  ].find(isUtf8Locale);
  if (inheritedUtf8Locale) return inheritedUtf8Locale;
  return platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
}

export function applyExecutionTextEnv(
  env: Record<string, string>,
  platform: NodeJS.Platform,
): void {
  const fallbackLocale = resolveFallbackUtf8Locale(env, platform);

  // The Bash tool's stdout/stderr is given to the UI and the consumption model as Unicode text.
  // On macOS GUI/remote hosts, if we inherit the C/POSIX locale, system tools like wc and ls will first replace the Chinese path with "??";
  // At this point, the front end can no longer get the original characters, so it must not be relied on to render React back to the bottom. This only happens when the locale is missing or clearly C/POSIX.
  // Specify the UTF-8 locale again, and ensure the overlay can still clearly cover what is behind.
  if (isMissingOrCLocale(getEnvValue(env, "LANG", platform))) {
    setEnvKey(env, "LANG", fallbackLocale, platform);
  }
  if (isMissingOrCLocale(getEnvValue(env, "LC_CTYPE", platform))) {
    setEnvKey(env, "LC_CTYPE", fallbackLocale, platform);
  }
  const lcAll = getEnvValue(env, "LC_ALL", platform);
  if (lcAll !== undefined && isMissingOrCLocale(lcAll)) {
    setEnvKey(env, "LC_ALL", fallbackLocale, platform);
  }

  for (const [key, value] of Object.entries(PYTHON_UTF8_ENV_PATCH)) {
    setEnvKey(env, key, value, platform);
  }
}

function analyzeUtf8Buffer(buffer: Buffer): Utf8BufferAnalysis {
  let hasNonAscii = false;
  for (let index = 0; index < buffer.length; index += 1) {
    const first = buffer[index]!;
    if (first <= 0x7f) {
      continue;
    }

    hasNonAscii = true;
    let needed = 0;
    let minCodePoint = 0;
    let codePoint = 0;
    if (first >= 0xc2 && first <= 0xdf) {
      needed = 1;
      minCodePoint = 0x80;
      codePoint = first & 0x1f;
    } else if (first >= 0xe0 && first <= 0xef) {
      needed = 2;
      minCodePoint = 0x800;
      codePoint = first & 0x0f;
    } else if (first >= 0xf0 && first <= 0xf4) {
      needed = 3;
      minCodePoint = 0x10000;
      codePoint = first & 0x07;
    } else {
      return { hasNonAscii, incomplete: false, valid: false };
    }

    if (index + needed >= buffer.length) {
      return { hasNonAscii, incomplete: true, valid: true };
    }

    for (let offset = 1; offset <= needed; offset += 1) {
      const next = buffer[index + offset]!;
      if ((next & 0xc0) !== 0x80) {
        return { hasNonAscii, incomplete: false, valid: false };
      }
      codePoint = (codePoint << 6) | (next & 0x3f);
    }

    if (
      codePoint < minCodePoint ||
      codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      return { hasNonAscii, incomplete: false, valid: false };
    }

    index += needed;
  }

  return { hasNonAscii, incomplete: false, valid: true };
}

export function decodeExecutionOutputBuffer(
  buffer: Buffer,
  legacyOutputEncoding: string | null = null,
): string {
  if (buffer.length === 0) return "";
  const analysis = analyzeUtf8Buffer(buffer);
  if (!legacyOutputEncoding || (analysis.valid && !analysis.incomplete)) {
    return buffer.toString("utf8");
  }
  return iconv.decode(buffer, legacyOutputEncoding);
}

export function createExecutionOutputStreamDecoder(legacyOutputEncoding: string | null) {
  if (!legacyOutputEncoding) {
    const decoder = new StringDecoder("utf8");
    return {
      write: (buffer: Buffer) => decoder.write(buffer),
    };
  }

  const utf8Decoder = new StringDecoder("utf8");
  const legacyDecoder = iconv.getDecoder(legacyOutputEncoding);
  let pending: Buffer = Buffer.alloc(0);
  let mode: "unknown" | "utf8" | "legacy" = "unknown";

  return {
    write(buffer: Buffer): string {
      if (mode === "utf8") {
        return utf8Decoder.write(buffer);
      }
      if (mode === "legacy") {
        return legacyDecoder.write(buffer);
      }

      const combined = pending.length > 0 ? Buffer.concat([pending, buffer]) : buffer;
      const analysis = analyzeUtf8Buffer(combined);
      if (!analysis.valid) {
        mode = "legacy";
        pending = Buffer.alloc(0);
        return legacyDecoder.write(combined);
      }
      if (analysis.incomplete) {
        pending = combined;
        return "";
      }

      pending = Buffer.alloc(0);
      if (analysis.hasNonAscii) {
        mode = "utf8";
        return utf8Decoder.write(combined);
      }
      return combined.toString("utf8");
    },
  };
}

/**
 * Legacy (non-UTF-8) output decoding only applied to Windows code pages. POSIX hosts decode UTF-8,
 * so there is no legacy encoding.
 */
export function resolveLegacyExecutionOutputEncoding(_options: {
  platform: NodeJS.Platform;
  processEnv: NodeJS.ProcessEnv;
}): string | null {
  return null;
}
