// Launch with the usual isolated home or a separately pinned Mac package. The common launcher
// verifies the executable hash and app.isPackaged. Pin the ASAR before reading its build identity.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { desktopAppPath } from "./desktop-acceptance-helpers.mjs";
import { dirname, join } from "node:path";
import { assert, runRealApp } from "./trd-real-app-common.mjs";

export async function pinnedDesktopLaunch(extraArgs = []) {
  const executable = process.env.ORVLET_PACKAGED_EXECUTABLE;
  const sha256 = process.env.ORVLET_PACKAGED_SHA256;
  const archive = process.env.ORVLET_PACKAGED_ASAR_SHA256;
  const commit = process.env.ORVLET_SOURCE_COMMIT;
  assert.equal(Boolean(executable), Boolean(sha256), "pin the executable");
  assert.equal(Boolean(executable), Boolean(archive), "pin the packaged app.asar");
  if (executable || commit) assert.match(commit ?? "", /^[a-f0-9]{40}$/u);
  if (executable) {
    const hash = createHash("sha256");
    const file = join(dirname(executable), "..", "Resources", "app.asar");
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    assert.equal(hash.digest("hex"), archive, "packaged archive changed before launch");
  }
  return {
    packagedExecutable: executable ? { path: executable, sha256 } : undefined,
    packagedArgs: ["--use-mock-keychain", "--disable-gpu", ...extraArgs],
  };
}

export async function runPinnedDesktop(options) {
  const launch = await pinnedDesktopLaunch(options.extraArgs);
  const commit = process.env.ORVLET_SOURCE_COMMIT;
  const archive = process.env.ORVLET_PACKAGED_ASAR_SHA256;
  return runRealApp({
    ...options,
    ...launch,
    scope: (launch.packagedExecutable ? "Packaged" : "Source") + " Electron, " + options.scope,
    async run(context) {
      if (commit) {
        assert.equal(context.report.build.buildCommitId, commit.slice(0, 8), "running build identity");
        context.report.sourceCommit = commit;
      }
      if (archive) context.report.asarSha256 = archive;
      return options.run(context);
    },
  });
}

/** Verify every launch in multi-start fixtures, including the launch after recovery. */
export async function recordPinnedDesktopBuild(app, report, launch) {
  const packaged = await app.evaluate(({ app }) => app.isPackaged);
  assert.equal(packaged, Boolean(launch.packagedExecutable), "running desktop kind");
  const build = packaged ? await app.evaluate(async ({ app }) => {
    const fs = process.getBuiltinModule("node:fs/promises");
    const path = process.getBuiltinModule("node:path");
    return JSON.parse(await fs.readFile(path.join(app.getAppPath(), "out/metadata/build-meta.json"), "utf8"));
  }) : JSON.parse(await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8"));
  const commit = process.env.ORVLET_SOURCE_COMMIT;
  if (commit) assert.equal(build.buildCommitId, commit.slice(0, 8));
  if (report.build) assert.deepEqual(build, report.build, "relaunch must use the same build");
  Object.assign(report, {
    build,
    sourceCommit: commit,
    packaged,
    executableSha256: launch.packagedExecutable?.sha256,
    asarSha256: process.env.ORVLET_PACKAGED_ASAR_SHA256,
  });
}
