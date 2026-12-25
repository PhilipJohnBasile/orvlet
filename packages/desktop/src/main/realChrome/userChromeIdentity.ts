import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Persistent browser identity of "Your Chrome" (specs/browser-use.md, "Your Chrome", "Browser
 * identity"). One stable id and fingerprint per dedicated profile folder, reused across sessions.
 * Only this small file is read or written; Chrome's own profile data (saved passwords, cookies,
 * history) is never opened.
 */

export const USER_CHROME_IDENTITY_FILE = "orvlet-identity.json";

export interface UserChromeIdentity {
  id: string;
  fingerprint: string;
  createdAt: string;
}

export function fingerprintFor(id: string, profileDirectory: string): string {
  return createHash("sha256").update(`${id}\n${profileDirectory}`).digest("hex").slice(0, 16);
}

function parse(raw: string, profileDirectory: string): UserChromeIdentity | null {
  try {
    const value = JSON.parse(raw) as Partial<UserChromeIdentity>;
    if (typeof value.id !== "string" || !value.id || typeof value.createdAt !== "string") {
      return null;
    }
    return {
      id: value.id,
      createdAt: value.createdAt,
      fingerprint: fingerprintFor(value.id, profileDirectory),
    };
  } catch {
    return null;
  }
}

/** Loads the identity of this profile folder, creating it once; later calls return the same one. */
export async function ensureUserChromeIdentity(
  profileDirectory: string,
  now: () => Date = () => new Date(),
): Promise<UserChromeIdentity> {
  await mkdir(profileDirectory, { recursive: true });
  const file = join(profileDirectory, USER_CHROME_IDENTITY_FILE);
  const existing = await readFile(file, "utf8").then(
    (raw) => parse(raw, profileDirectory),
    () => null,
  );
  if (existing) return existing;
  const id = randomUUID();
  const createdAt = now().toISOString();
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify({ id, createdAt }), "utf8");
  await rename(temporary, file);
  return { id, createdAt, fingerprint: fingerprintFor(id, profileDirectory) };
}
