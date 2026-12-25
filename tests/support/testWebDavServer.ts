// A real WebDAV server for tests: macOS's Apache httpd with mod_dav/mod_dav_fs, started
// unprivileged in the foreground on 127.0.0.1 (high port) with its own config, document root and
// logs under a scratch folder. Nothing system-wide is configured or started.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort } from "./unprivilegedSshd.ts";

export const webDavServerAvailable =
  existsSync("/usr/sbin/httpd") && existsSync("/usr/libexec/apache2/mod_dav.so") && existsSync("/usr/libexec/apache2/mod_dav_fs.so");

export interface TestWebDavServer {
  url: string;
  root: string;
  stop(): Promise<void>;
}

export async function startTestWebDavServer(options: { basicAuth?: { user: string; password: string } } = {}): Promise<TestWebDavServer> {
  const base = process.env.ORVLET_TEST_SSHD_DIR?.trim() || tmpdir();
  await mkdir(base, { recursive: true });
  const dir = await realpath(await mkdtemp(join(base, "webdav-")));
  const root = join(dir, "dav");
  await mkdir(join(root, "share"), { recursive: true });
  await mkdir(join(dir, "logs"));
  const port = await freePort();
  const auth = options.basicAuth
    ? [
        "LoadModule auth_basic_module libexec/apache2/mod_auth_basic.so",
        "LoadModule authn_core_module libexec/apache2/mod_authn_core.so",
        "LoadModule authn_file_module libexec/apache2/mod_authn_file.so",
        "LoadModule authz_user_module libexec/apache2/mod_authz_user.so",
      ]
    : [];
  if (options.basicAuth) {
    // Apache accepts {SHA} (base64 SHA-1) entries in htpasswd files.
    const { createHash } = await import("node:crypto");
    const digest = createHash("sha1").update(options.basicAuth.password).digest("base64");
    await writeFile(join(dir, "htpasswd"), `${options.basicAuth.user}:{SHA}${digest}\n`);
  }
  await writeFile(
    join(dir, "httpd.conf"),
    [
      'ServerRoot "/usr"',
      `Listen 127.0.0.1:${port}`,
      `PidFile ${dir}/httpd.pid`,
      `ErrorLog ${dir}/logs/error.log`,
      "LoadModule mpm_prefork_module libexec/apache2/mod_mpm_prefork.so",
      "LoadModule authz_core_module libexec/apache2/mod_authz_core.so",
      "LoadModule unixd_module libexec/apache2/mod_unixd.so",
      "LoadModule dav_module libexec/apache2/mod_dav.so",
      "LoadModule dav_fs_module libexec/apache2/mod_dav_fs.so",
      ...auth,
      `DavLockDB ${dir}/davlock`,
      `DocumentRoot ${root}`,
      `<Directory ${root}>`,
      "  Dav On",
      ...(options.basicAuth
        ? ["  AuthType Basic", '  AuthName "test"', `  AuthUserFile ${dir}/htpasswd`, "  Require valid-user"]
        : ["  Require all granted"]),
      "</Directory>",
      "ServerName 127.0.0.1",
      "",
    ].join("\n"),
  );
  const child: ChildProcess = spawn("/usr/sbin/httpd", ["-f", join(dir, "httpd.conf"), "-DFOREGROUND"], {
    stdio: "ignore",
    // httpd signals its whole process group on shutdown; give it its own group.
    detached: true,
  });
  let up = false;
  for (let attempt = 0; attempt < 50 && !up; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    up = await fetch(`http://127.0.0.1:${port}/`, { method: "OPTIONS" }).then(
      () => true,
      () => false,
    );
  }
  assert.ok(up, `httpd did not start: ${await readFile(join(dir, "logs", "error.log"), "utf8").catch(() => "")}`);
  return {
    url: `http://127.0.0.1:${port}/share/`,
    root: join(root, "share"),
    stop: async () => {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
      await rm(dir, { recursive: true, force: true });
    },
  };
}
