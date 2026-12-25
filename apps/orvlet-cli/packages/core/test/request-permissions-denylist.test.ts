// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/request-permissions-denylist.test.ts
// specs/request-permissions-tool.md: folders where a written file runs later outside the sandbox or
// changes what confines it are refused without asking, by rule: every dot-folder in the home folder,
// ~/Library, ~/Applications, any bin or sbin folder, any folder on PATH (or inside or containing
// one), system folders, and folders that contain any of these.
import assert from "node:assert/strict";
import test from "node:test";
import { forbiddenFolderReason } from "../src/tool/handlers/request-permissions.ts";

const HOME = "/Users/someone";
const PATH = ["/usr/bin", "/bin", `${HOME}/.local/node-v26.12.0/bin`, "/opt/homebrew/bin", `${HOME}/Library/pnpm`, "/Volumes/Tools/shims"].join(":");

test("persistence, configuration and program folders, and folders containing them, are refused", () => {
  for (const path of [
    "/",
    "/Users",
    HOME,
    // Dot-folders in the home folder, whatever tool they belong to.
    `${HOME}/.config`,
    `${HOME}/.config/git`,
    `${HOME}/.local`,
    `${HOME}/.local/node-v26.12.0/bin`,
    `${HOME}/.cargo/bin`,
    `${HOME}/.bun/bin`,
    `${HOME}/.npm-global/bin`,
    `${HOME}/.claude`,
    `${HOME}/.codex`,
    `${HOME}/.zsh`,
    `${HOME}/.oh-my-zsh/custom`,
    `${HOME}/.git-templates/hooks`,
    `${HOME}/.kube`,
    `${HOME}/.docker`,
    `${HOME}/.ssh`,
    `${HOME}/.orvlet/cli`,
    // ~/Library and ~/Applications.
    `${HOME}/Library`,
    `${HOME}/Library/LaunchAgents`,
    `${HOME}/Library/pnpm`,
    `${HOME}/Library/Keychains`,
    `${HOME}/Library/Application Support/Orvlet`,
    `${HOME}/Library/Application Support/Code/User`,
    `${HOME}/Applications`,
    // Program folders by name.
    `${HOME}/go/bin`,
    `${HOME}/bin`,
    "/Volumes/Build/tools/bin",
    // Folders on PATH, inside one, or containing one.
    "/Volumes/Tools/shims",
    "/Volumes/Tools/shims/sub",
    "/Volumes/Tools",
    // System folders.
    "/Applications",
    "/Applications/Some.app",
    "/Library",
    "/Library/LaunchDaemons",
    "/Library/Application Support",
    "/opt/homebrew",
    "/opt/homebrew/Cellar",
    "/opt",
    "/usr/local",
    "/usr/local/share/app-data",
    "/usr",
    "/etc",
  ]) {
    assert.ok(forbiddenFolderReason(path, HOME, PATH), path);
  }
});

test("ordinary folders can be asked for", () => {
  for (const path of [`${HOME}/projects/other`, `${HOME}/go/pkg/cache`, "/Volumes/Build/out", "/opt/tools/cache", "/private/var/build"]) {
    assert.equal(forbiddenFolderReason(path, HOME, PATH), undefined, path);
  }
});
