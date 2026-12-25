// A hostile or compromised server cannot make Remote Files write outside the chosen folder, and
// the Host's RPC surface only takes validated calls (specs/remote-files.md, "Untrusted servers").
// Ported from the independent P15 review probes. Scratch folders and 127.0.0.1 only.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { ProxyChannel } from "../packages/rpc/src/proxy-channel.ts";
import { hasControlCharacters, isProtectedSyncPath, isSafeEntryName, matchesIgnoreRule } from "../packages/shared/src/index.ts";
import { RemoteFilesService } from "../packages/server/src/remote/files/remoteFilesService.ts";
import { WebDavFileSystem, prepareLocalPathInside } from "../packages/server/src/remote/files/fileSystems.ts";
import { decodeProfileBundle, encodeProfileBundle } from "../packages/server/src/remote/files/profileBundle.ts";
import { createRemoteFilesHost } from "../packages/desktop/src/host/remoteFilesHost.ts";

/** A server whose listing of /srv/share contains `names` (each a 5-byte file). */
function hostileFs(names: string[]) {
  const now = Date.now();
  const file = (name: string) => ({ name, path: `/srv/share/${name}`, type: "file" as const, size: 5, mtimeMs: now });
  return {
    kind: "sftp" as const,
    async home() {
      return "/srv";
    },
    async list(path: string) {
      return path === "/srv/share" ? names.map(file) : [];
    },
    async stat(path: string) {
      if (path === "/srv/share") return { name: "share", path, type: "directory" as const, size: 0, mtimeMs: now };
      const name = names.find((candidate) => path === `/srv/share/${candidate}`);
      return name ? file(name) : null;
    },
    async openRead() {
      return Readable.from([Buffer.from("PWNED")]);
    },
    async writeAtomic() {
      throw new Error("not used");
    },
    async mkdirp() {},
    async remove() {},
    async rename() {},
    join: (...parts: string[]) => parts.join("/").replace(/\/+/gu, "/"),
    dirname: (path: string) => path.slice(0, path.lastIndexOf("/")) || "/",
    basename: (path: string) => path.slice(path.lastIndexOf("/") + 1),
    close() {},
  };
}

function attach(service: RemoteFilesService, fs: unknown): void {
  (service as unknown as { sessions: Map<string, unknown> }).sessions.set("s1", {
    view: { sessionId: "s1", endpointId: "e", name: "hostile", kind: "sftp", homePath: "/srv", status: "connected" },
    fs,
    endpoint: { id: "e", name: "hostile", kind: "sftp", host: "h", username: "u", createdAt: 0 },
    close() {},
    client: null,
    closedByUser: false,
    reconnectTimer: null,
  });
}

const HOSTILE_NAMES = ["../../../ESCAPED.txt", "..", ".", "a/../../ESCAPED2.txt", "nul\0.txt", "back\\slash.txt"];

test("listing names are single safe segments", () => {
  for (const name of HOSTILE_NAMES) assert.equal(isSafeEntryName(name), false, name);
  for (const name of ["ok.txt", "..hidden", "a b & ü", ".env"]) assert.equal(isSafeEntryName(name), true, name);
  assert.equal(hasControlCharacters("x\x03 touch INJECTED\r#"), true);
  assert.equal(hasControlCharacters("x\u009b"), true, "C1 controls count");
  assert.equal(hasControlCharacters("/home/me/projects ü"), false);
});

for (const mode of ["download-folder", "download-sync", "two-way-sync"] as const) {
  test(`a hostile listing cannot write outside the chosen folder (${mode})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-hostile-"));
    const service = new RemoteFilesService({ storageDir: join(dir, "store") });
    const inner = join(dir, "a", "b", "dest");
    await mkdir(inner, { recursive: true });
    attach(service, hostileFs([...HOSTILE_NAMES, "legit.txt"]));
    try {
      if (mode === "download-folder") {
        await service.enqueueTransfer({ sessionId: "s1", direction: "download", sources: ["/srv/share"], destinationFolder: inner, conflict: "overwrite" });
        await service.waitForTransfers();
        assert.equal(await readFile(join(inner, "share", "legit.txt"), "utf8"), "PWNED", "safe names still download");
      } else {
        const direction = mode === "download-sync" ? "download" : "two-way";
        const plan = await service.previewSync({ sessionId: "s1", localRoot: inner, remoteRoot: "/srv/share", options: { direction, deleteOrphans: true, ignore: [], conflictRule: "remote" } });
        assert.deepEqual(plan.items.map((item) => item.path), ["legit.txt"], "only safe names reach the plan");
        await service.applySync({ planId: plan.planId });
        assert.equal(await readFile(join(inner, "legit.txt"), "utf8"), "PWNED");
      }
      for (const escaped of [join(dir, "ESCAPED.txt"), join(dir, "a", "ESCAPED.txt"), join(dir, "a", "b", "ESCAPED.txt"), join(dir, "a", "ESCAPED2.txt"), join(dir, "a", "b", "ESCAPED2.txt")]) {
        assert.equal(existsSync(escaped), false, `nothing written at ${escaped}`);
      }
    } finally {
      (service as unknown as { sessions: Map<string, unknown> }).sessions.clear();
      await service.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("symbolic links inside the synced folder are never followed or replaced", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-symlink-"));
  const service = new RemoteFilesService({ storageDir: join(dir, "store") });
  try {
    const root = join(dir, "root");
    const outside = join(dir, "outside");
    await mkdir(root);
    await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "keep me\n");
    await symlink(outside, join(root, "linkdir"));
    await symlink(join(outside, "secret.txt"), join(root, "linkfile.txt"));
    await assert.rejects(prepareLocalPathInside(root, join(root, "linkdir", "x.txt")), /symbolic link/u);
    await assert.rejects(prepareLocalPathInside(root, join(root, "linkfile.txt")), /symbolic link/u);
    await assert.rejects(prepareLocalPathInside(root, join(dir, "sibling.txt")), /outside/u);
    await assert.rejects(prepareLocalPathInside(root, root), /outside/u);
    await prepareLocalPathInside(root, join(root, "new", "deep", "ok.txt"));
    assert.ok(existsSync(join(root, "new", "deep")), "missing folders are created one level at a time");

    // A remote sync that targets the linked paths reports errors and writes nothing outside.
    const remote = join(dir, "remote");
    await mkdir(join(remote, "linkdir"), { recursive: true });
    await writeFile(join(remote, "linkdir", "x.txt"), "from the server\n");
    await writeFile(join(remote, "linkfile.txt"), "overwrite attempt\n");
    const plan = await service.previewSync({ sessionId: null, localRoot: remote, remoteRoot: root, options: { direction: "upload", deleteOrphans: false, ignore: [], conflictRule: "skip" } });
    const result = await service.applySync({ planId: plan.planId });
    assert.equal(result.errors.length, 2, JSON.stringify(result));
    assert.equal(existsSync(join(outside, "x.txt")), false);
    assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "keep me\n");
  } finally {
    await service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("WebDAV: only direct children with safe names are listed", async () => {
  const body = `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">
    <D:response><D:href>/dav/share/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>
    <D:response><D:href>/dav/share/ok.txt</D:href><D:propstat><D:prop><D:getcontentlength>3</D:getcontentlength></D:prop></D:propstat></D:response>
    <D:response><D:href>/dav/share/..%2F..%2FESCAPED.txt</D:href><D:propstat><D:prop><D:getcontentlength>1</D:getcontentlength></D:prop></D:propstat></D:response>
    <D:response><D:href>/dav/share/%2E%2E</D:href><D:propstat><D:prop></D:prop></D:propstat></D:response>
    <D:response><D:href>/dav/other/stolen.txt</D:href><D:propstat><D:prop></D:prop></D:propstat></D:response>
    <D:response><D:href>/dav/share/sub/deep.txt</D:href><D:propstat><D:prop></D:prop></D:propstat></D:response>
    <D:response><D:href>http://127.0.0.1/dav/share/%25bad%ZZ</D:href><D:propstat><D:prop></D:prop></D:propstat></D:response>
  </D:multistatus>`;
  const server = createServer((_request, response) => {
    response.writeHead(207, { "content-type": "application/xml" });
    response.end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const dav = new WebDavFileSystem(`http://127.0.0.1:${(server.address() as { port: number }).port}/dav/share/`);
    const entries = await dav.list("/dav/share");
    assert.deepEqual(entries.map((entry) => [entry.name, entry.path]), [["ok.txt", "/dav/share/ok.txt"]]);
  } finally {
    server.close();
  }
});

test("imported profiles never keep agent forwarding; truncated tags are rejected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-import-"));
  const service = new RemoteFilesService({ storageDir: join(dir, "store") });
  try {
    const foreign = { id: "abc", name: "Foreign", kind: "sftp" as const, host: "h.example", username: "u", forwardAgent: true, createdAt: 1 };
    const plain = await encodeProfileBundle([foreign]);
    const read = await decodeProfileBundle(plain);
    assert.equal(read.endpoints[0]!.forwardAgent, undefined, "reading drops forwardAgent");
    const imported = await service.importProfiles({ endpoints: [foreign] });
    assert.equal(imported.added[0]!.forwardAgent, undefined, "importing drops forwardAgent");
    assert.equal((await service.listEndpoints())[0]!.forwardAgent, undefined);

    const encrypted = await encodeProfileBundle([foreign], { password: "long enough pw" });
    const truncated = { ...encrypted, cipher: { ...encrypted.cipher!, tagBase64: Buffer.from(encrypted.cipher!.tagBase64, "base64").subarray(0, 4).toString("base64") } };
    await assert.rejects(decodeProfileBundle(truncated, "long enough pw"), /modified/u);
  } finally {
    await service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the Host exposes only public methods with validated arguments", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-rpc-"));
  const host = createRemoteFilesHost({ dataRoot: dir, logger: { info: () => undefined, warn: () => undefined } });
  try {
    const channel = ProxyChannel.fromService<unknown>(host.service);
    for (const internal of ["dispose", "runDueJobs", "waitForTransfers", "openConnection", "constructor", "__proto__"]) {
      await assert.rejects(async () => channel.call(undefined, internal), /Method not found/u, internal);
    }
    await assert.rejects(async () => channel.call(undefined, "listDirectory", [{ sessionId: null }]), /Invalid arguments/u);
    await assert.rejects(async () => channel.call(undefined, "listDirectory", [{ sessionId: null, path: "/tmp", extra: 1 }]), /Invalid arguments/u);
    await assert.rejects(async () => channel.call(undefined, "saveEndpoint", [{ name: "x", kind: "sftp", host: "a,*.evil", username: "u" }]), /not allowed|Invalid/u);
    await assert.rejects(async () => channel.call(undefined, "connect", [{ endpointId: "../x" }]), /Invalid arguments/u);
    assert.deepEqual(await channel.call(undefined, "listEndpoints"), []);
  } finally {
    host.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Round 3 (case-insensitive volumes, Unicode forms, protected paths); ported from round3-probe.

type TreeNode = { type: "file"; data: string; mtimeMs: number } | { type: "directory"; children: Record<string, TreeNode> };

function treeFs(root: Record<string, TreeNode>) {
  const top: TreeNode = { type: "directory", children: root };
  const find = (path: string): TreeNode | null => {
    if (!path.startsWith("/srv/share")) return null;
    let node: TreeNode = top;
    for (const segment of path.slice("/srv/share".length).split("/").filter(Boolean)) {
      if (node.type !== "directory") return null;
      const next: TreeNode | undefined = node.children[segment];
      if (!next) return null;
      node = next;
    }
    return node;
  };
  const entry = (path: string, node: TreeNode) => ({
    name: path.slice(path.lastIndexOf("/") + 1),
    path,
    type: node.type,
    size: node.type === "file" ? Buffer.byteLength(node.data) : 0,
    mtimeMs: node.type === "file" ? node.mtimeMs : 0,
  });
  return {
    ...hostileFs([]),
    async list(path: string) {
      const node = find(path);
      return node?.type === "directory" ? Object.entries(node.children).map(([name, child]) => entry(`${path}/${name}`, child)) : [];
    },
    async stat(path: string) {
      const node = find(path);
      return node ? entry(path, node) : null;
    },
    async openRead(path: string) {
      const node = find(path);
      return Readable.from([Buffer.from(node?.type === "file" ? node.data : "")]);
    },
  };
}

const file = (data: string): TreeNode => ({ type: "file", data, mtimeMs: Date.now() });

async function withHostile(fs: unknown, run: (service: RemoteFilesService, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-hostile-r3-"));
  const service = new RemoteFilesService({ storageDir: join(dir, "store") });
  attach(service, fs);
  try {
    await run(service, dir);
  } finally {
    (service as unknown as { sessions: Map<string, unknown> }).sessions.clear();
    await service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

test("a server's .GIT/config never replaces the local .git/config (download and two-way)", async () => {
  const evil = "[core]\n\tfsmonitor = touch /tmp/ORVLET-FSMONITOR-RAN\n";
  await withHostile(treeFs({ ".GIT": { type: "directory", children: { config: file(evil) } }, "README.md": file("hi") }), async (service, dir) => {
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    await writeFile(join(repo, ".git", "config"), "[core]\n\tbare = false\n");
    for (const direction of ["download", "two-way"] as const) {
      // Even with no ignore rules at all, .git is protected.
      for (const ignore of [[".git"], []]) {
        const plan = await service.previewSync({ sessionId: "s1", localRoot: repo, remoteRoot: "/srv/share", options: { direction, deleteOrphans: true, ignore, conflictRule: "remote" } });
        assert.equal(plan.items.some((item) => item.path.toLowerCase().startsWith(".git/") && item.action !== "skip"), false, JSON.stringify(plan.items));
        await service.applySync({ planId: plan.planId });
        assert.equal(await readFile(join(repo, ".git", "config"), "utf8"), "[core]\n\tbare = false\n");
      }
    }
    // Downloading a folder named .GIT (any case) is refused outright.
    await assert.rejects(service.enqueueTransfer({ sessionId: "s1", direction: "download", sources: ["/srv/share/.GIT"], destinationFolder: repo, conflict: "overwrite" }), /protected/u);
    assert.deepEqual((await readdir(join(repo, ".git"))).sort(), ["config"]);
  });
});

test("names that differ only in case or Unicode form are conflicts and the plan settles", async () => {
  const nfc = "café.txt";
  const nfd = "café.txt";
  await withHostile(treeFs({ "NOTES.txt": file("REMOTE-UPPER"), "Notes.txt": file("REMOTE-MIXED"), [nfc]: file("NFC"), [nfd]: file("NFD") }), async (service, dir) => {
    const local = join(dir, "local");
    await mkdir(local);
    await writeFile(join(local, "notes.txt"), "LOCAL-ORIGINAL");
    for (let round = 0; round < 2; round += 1) {
      const plan = await service.previewSync({ sessionId: "s1", localRoot: local, remoteRoot: "/srv/share", options: { direction: "download", deleteOrphans: true, ignore: [], conflictRule: "remote" } });
      assert.deepEqual(plan.items.map((item) => item.action), ["conflict", "conflict", "conflict", "conflict", "conflict"], JSON.stringify(plan.items));
      const result = await service.applySync({ planId: plan.planId });
      assert.deepEqual([result.copied, result.deleted, result.errors.length], [0, 0, 0]);
    }
    assert.deepEqual(await readdir(local), ["notes.txt"]);
    assert.equal(await readFile(join(local, "notes.txt"), "utf8"), "LOCAL-ORIGINAL");
  });
});

// Look-alike separators, built from code points to keep the source ASCII.
const FULLWIDTH_SLASH_NAME = `a${String.fromCodePoint(0xff0f)}b.txt`;
const DIVISION_SLASH_NAME = `a${String.fromCodePoint(0x2215)}b.txt`;

test("ignore rules are case- and normalization-insensitive; look-alike separators stay single files", async () => {
  assert.equal(matchesIgnoreRule("NODE_MODULES/x.js", ["node_modules"]), true);
  assert.equal(matchesIgnoreRule("src/Café/a.TMP", ["café", "*.tmp"]), true);
  assert.equal(matchesIgnoreRule(".Orvlet-Sync-Trash/run/x", []), true);
  assert.equal(isProtectedSyncPath("a/.GIT/config"), true);
  assert.equal(isProtectedSyncPath("a/.x.orvlet-partial-staged-1"), true);
  assert.equal(isProtectedSyncPath("a/.gitignore"), false);
  await withHostile(treeFs({ [FULLWIDTH_SLASH_NAME]: file("FW"), [DIVISION_SLASH_NAME]: file("DIV"), "a:b.txt": file("COLON") }), async (service, dir) => {
    const local = join(dir, "local");
    await mkdir(local);
    const plan = await service.previewSync({ sessionId: "s1", localRoot: local, remoteRoot: "/srv/share", options: { direction: "download", deleteOrphans: false, ignore: [], conflictRule: "skip" } });
    assert.equal((await service.applySync({ planId: plan.planId })).copied, 3);
    assert.equal(existsSync(join(local, "a")), false, "no separator was interpreted");
    assert.deepEqual((await readdir(local)).sort(), ["a:b.txt", DIVISION_SLASH_NAME, FULLWIDTH_SLASH_NAME].sort());
  });
});

test("a failed item leaves no partial files behind", async () => {
  await withHostile(treeFs({ ["L".repeat(300)]: file("LONG"), "ok.txt": file("OK") }), async (service, dir) => {
    const local = join(dir, "local");
    await mkdir(local);
    const plan = await service.previewSync({ sessionId: "s1", localRoot: local, remoteRoot: "/srv/share", options: { direction: "download", deleteOrphans: false, ignore: [], conflictRule: "skip" } });
    const result = await service.applySync({ planId: plan.planId });
    assert.equal(result.copied, 1);
    assert.equal(result.errors.length, 1);
    assert.deepEqual(await readdir(local), ["ok.txt"], "no .orvlet-partial files remain");
  });
});
