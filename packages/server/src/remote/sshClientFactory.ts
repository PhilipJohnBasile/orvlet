import { createRequire } from "node:module";
import type { Client } from "ssh2";

let clientConstructor: typeof Client | undefined;

/**
 * Creates an ssh2 client, loading the ssh2 package (about 10 MiB resident) the first time a remote connection is made
 * instead of when the Local Host starts (specs/resident-memory.md, row 2842).
 */
export function createSshClient(): Client {
  clientConstructor ??= (createRequire(import.meta.url)("ssh2") as typeof import("ssh2")).Client;
  return new clientConstructor();
}
