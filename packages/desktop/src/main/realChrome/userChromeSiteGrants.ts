import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

/**
 * Per-site grants for the user's Chrome (specs/browser-use.md, "Your Chrome"). The agent may open or
 * act in a site only after the user granted that exact origin in Settings. Grants are stored
 * locally, never contain credentials, and a grant for one origin never covers another.
 */

export const USER_CHROME_GRANTS_FILE = "orvlet-site-grants.json";

const fileSchema = z.object({ version: z.literal(1), origins: z.array(z.string()) });

/** Returns the canonical `http(s)://host[:port]` origin of a URL or origin string, or null. */
export function normalizeGrantOrigin(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value.trim().includes("://") ? value.trim() : `https://${value.trim()}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  return parsed.origin;
}

export class UserChromeSiteGrants {
  private origins: Set<string> | null = null;
  private readonly file: string;
  private readonly listeners = new Set<() => void>();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(profileDirectory: string) {
    this.file = join(profileDirectory, USER_CHROME_GRANTS_FILE);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async load(): Promise<Set<string>> {
    if (this.origins) return this.origins;
    let origins = new Set<string>();
    try {
      const parsed = fileSchema.parse(JSON.parse(await readFile(this.file, "utf8")));
      origins = new Set(
        parsed.origins.map((origin) => normalizeGrantOrigin(origin)).filter((o): o is string => !!o),
      );
    } catch {
      // Missing or corrupt: start with no grants (never widen access on a bad file).
    }
    this.origins = origins;
    return origins;
  }

  private persist(origins: Set<string>): Promise<void> {
    const body = JSON.stringify({ version: 1, origins: [...origins].sort() });
    this.writeChain = this.writeChain.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const temp = `${this.file}.tmp`;
      await writeFile(temp, body, { mode: 0o600 });
      await rename(temp, this.file);
    });
    return this.writeChain;
  }

  async list(): Promise<string[]> {
    return [...(await this.load())].sort();
  }

  async isGranted(url: string): Promise<boolean> {
    if (url === "about:blank") return true;
    const origin = normalizeGrantOrigin(url);
    return origin !== null && (await this.load()).has(origin);
  }

  async grant(site: string): Promise<string[]> {
    const origin = normalizeGrantOrigin(site);
    if (!origin) throw new Error("Enter a site such as https://example.com.");
    const origins = await this.load();
    if (!origins.has(origin)) {
      origins.add(origin);
      await this.persist(origins);
      for (const listener of this.listeners) listener();
    }
    return this.list();
  }

  async revoke(site: string): Promise<string[]> {
    const origin = normalizeGrantOrigin(site);
    const origins = await this.load();
    if (origin && origins.delete(origin)) {
      await this.persist(origins);
      for (const listener of this.listeners) listener();
    }
    return this.list();
  }
}
