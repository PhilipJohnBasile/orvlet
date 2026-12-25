import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { dirname, join } from "node:path";

export async function digest(file) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}

// Bind an isolated desktop session to both the executable and its renderer archive before launch.
export async function pinnedSessionExecutable(report) {
  const executablePath = process.env.ORVLET_PACKAGED_EXECUTABLE;
  report.sourceCommit = process.env.ORVLET_SOURCE_COMMIT;
  if (!executablePath) {
    assert.equal(process.env.ORVLET_PACKAGED_SHA256, undefined);
    assert.equal(process.env.ORVLET_PACKAGED_ASAR_SHA256, undefined);
    return undefined;
  }
  assert.match(report.sourceCommit ?? "", /^[a-f0-9]{40}$/u);
  report.executableSha256 = await digest(executablePath);
  report.asarSha256 = await digest(join(dirname(executablePath), "..", "Resources", "app.asar"));
  assert.equal(report.executableSha256, process.env.ORVLET_PACKAGED_SHA256);
  assert.equal(report.asarSha256, process.env.ORVLET_PACKAGED_ASAR_SHA256);
  return executablePath;
}

export async function verifySessionIdentity(session, report) {
  const identity = await session.app.evaluate(async ({ app }) => {
    const fs = process.getBuiltinModule("node:fs/promises");
    const path = process.getBuiltinModule("node:path");
    const build = JSON.parse(await fs.readFile(path.join(app.getAppPath(), "out/metadata/build-meta.json"), "utf8"));
    return { packaged: app.isPackaged, build };
  });
  assert.equal(identity.packaged, Boolean(report.executableSha256));
  report.build = identity.build;
  if (report.sourceCommit) assert.equal(report.build.buildCommitId, report.sourceCommit.slice(0, 8));
}
