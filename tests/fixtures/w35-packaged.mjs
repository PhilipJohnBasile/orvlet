// Lane w35: run an existing acceptance fixture against the installed, packaged app.
// Set ORVLET_PACKAGED_EXECUTABLE=/Applications/Orvlet.app/Contents/MacOS/Orvlet. The pin is the
// executable's SHA-256, checked again by launchDesktop before it starts.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export async function packagedPinFromEnv() {
  const path = process.env.ORVLET_PACKAGED_EXECUTABLE?.trim();
  if (!path) return undefined;
  return { path, sha256: createHash("sha256").update(await readFile(path)).digest("hex") };
}

export const packagedArgs = ["--use-mock-keychain", "--disable-gpu"];
