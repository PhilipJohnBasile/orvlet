// Import first in a test file: points this test process's HOME (and the shell history and zsh
// folders) at a new scratch folder before any other module reads it, so nothing in the test can read
// or write the user's real ~/.orvlet, ~/.gitconfig or shell files. The folder is removed on exit.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const scratchProcessHome = mkdtempSync(join(tmpdir(), "orvlet-test-home-"));
process.env.HOME = scratchProcessHome;
process.env.ZDOTDIR = scratchProcessHome;
process.env.HISTFILE = join(scratchProcessHome, ".history");
process.env.XDG_CONFIG_HOME = join(scratchProcessHome, ".config");
process.on("exit", () => {
  try {
    rmSync(scratchProcessHome, { recursive: true, force: true });
  } catch {
    // Best effort.
  }
});
