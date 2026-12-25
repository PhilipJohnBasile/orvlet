import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const bundle = fileURLToPath(
  new URL("../apps/orvlet-cli/packages/cli/dist/orvlet.cjs", import.meta.url),
);
const root = fileURLToPath(new URL("../", import.meta.url));

for (const command of ["--help", "login", "logout"]) {
  test(`compiled CLI ${command} does not open a network connection or mutate credentials`, async () => {
    await access(bundle); // Fail rather than silently skipping a missing build.
    const dir = await mkdtemp(join(tmpdir(), "orvlet-cli-no-account-"));
    try {
      const guard = join(dir, "network-guard.cjs");
      const networkAttempt = join(dir, "network-attempt");
      const credentials = join(dir, "credentials.json");
      const credentialContents = JSON.stringify({ preserved: "inert-profile-fixture" });
      await writeFile(credentials, credentialContents);
      await writeFile(
        guard,
        `
        const fs = require('node:fs');
        function blocked() {
          fs.writeFileSync(${JSON.stringify(networkAttempt)}, 'network attempted');
          throw new Error('Network is forbidden in this test');
        }
        globalThis.fetch = blocked;
        for (const [module, names] of Object.entries({
          'node:http': ['request','get'], 'node:https': ['request','get'],
          'node:net': ['connect','createConnection'], 'node:tls': ['connect'],
          'node:dns': ['lookup','resolve'],
        })) for (const name of names) require(module)[name] = blocked;
        require('node:module').syncBuiltinESMExports();
      `,
      );
      const result = spawnSync(process.execPath, ["--require", guard, bundle, command], {
        cwd: root,
        encoding: "utf8",
        timeout: 15000,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          USERPROFILE: dir,
          ORVLET_DATA_BASE_DIR: dir,
          ORVLET_CREDENTIAL_SECRET: "isolated-cli-test-secret",
          LANG: "en_US.UTF-8",
          NO_COLOR: "1",
        },
      });
      assert.equal(result.error, undefined);
      assert.equal(result.signal, null);
      assert.equal(result.status, command === "--help" ? 0 : 1, result.stderr);
      const output = result.stdout + result.stderr;
      if (command === "--help") {
        assert.match(output, /orvlet \[command\]/);
        assert.doesNotMatch(output, /login \[zai|Login to Z|BigModel Coding Plan/);
      } else {
        assert.match(output, new RegExp(`Unknown command: ${command}`));
      }
      await assert.rejects(access(networkAttempt), { code: "ENOENT" });
      assert.equal(await readFile(credentials, "utf8"), credentialContents);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
