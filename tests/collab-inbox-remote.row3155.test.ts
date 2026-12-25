import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stageCollabInboxUpload } from "../packages/ui/src/collab/collabInboxTransfer.ts";
import { createRemotePromptAttachmentTransferService } from "../packages/desktop/src/host/promptAttachmentTransferService.ts";
import { createCollabInboxOwner } from "../packages/services/src/collab-inbox/collabInboxOwner.ts";

test("existing owner-routed transfer copies desktop bytes into a different native namespace before remote hold; identities remain distinct", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "collab-remote-filesystems-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const desktop = join(root, "desktop-native"); const remote = join(root, "remote-native");
  await mkdir(desktop); await mkdir(remote);
  const source = join(desktop, "upload.txt"); await writeFile(source, "desktop upload bytes");
  const uploaded: Array<[string, string]> = [];
  // A disposable backend with disjoint desktop/remote namespaces. Its remote commands cannot
  // access desktop paths; upload is the only edge that can read the desktop filesystem.
  const backend = {
    async exec(command: string) {
      const stdout = new PassThrough(); const stderr = new PassThrough();
      let close!: (code: number) => void;
      const stream = { stdout, stderr, onClose: (fn: (code: number) => void) => { close = fn; return { dispose() {} }; } };
      setTimeout(async () => {
        try {
          const args = [...command.matchAll(/'([^']*)'/g)].map((m) => m[1]!);
          assert.ok(args.every((p) => p.startsWith(remote)), "remote exec never reads desktop-native paths");
          if (command === 'printf %s "$HOME"') stdout.write(remote);
          else if (command.startsWith("mkdir -p")) { await mkdir(args[0]!, { recursive: true }); }
          else if (command.startsWith("command chmod 600")) await chmod(args[0]!, 0o600);
          else if (command.startsWith("rm -f")) { await rm(args[0]!, { force: true }); await rm(dirname(args[0]!), { recursive: true, force: true }); }
          else assert.ok(command.startsWith("if [ -d"), `unexpected remote command: ${command}`);
          close(0);
        } catch (error) { stderr.write(String(error)); close(1); }
      }, 0);
      return stream;
    },
    async upload(from: string, to: string) {
      assert.ok(from.startsWith(desktop)); assert.ok(to.startsWith(remote));
      uploaded.push([from, to]); await copyFile(from, to);
    },
  };
  const transfer = createRemotePromptAttachmentTransferService(backend as never);
  const task = { taskId: "task", workspacePath: "/same/path", workspaceIdentity: "remote:ssh:one:/same/path", remoteSessionId: "remote-one" };
  const upload = { requestId: "request", sessionId: "share", taskId: task.taskId, guestId: "guest", guest: "Sam", text: "hello", files: [{ fileId: "file", name: "notes.txt", mediaType: "text/plain", bytes: 20, path: source }] };
  const staged = await stageCollabInboxUpload(upload, task, transfer);
  assert.equal(uploaded.length, 1);
  assert.notEqual(staged.files[0]!.path, source);
  assert.equal(await readFile(staged.files[0]!.path, "utf8"), "desktop upload bytes");
  const owner = createCollabInboxOwner({ rootDir: () => join(remote, "inbox"), tasks: { sendPrompt: async () => {} } });
  t.after(() => owner.dispose());
  const { taskId: _taskId, ...hold } = upload;
  assert.equal((await owner.hold({ ...hold, task, files: staged.files })).ok, true);
  await staged.cleanup();
  assert.equal(await readFile(source, "utf8"), "desktop upload bytes");
  await assert.rejects(readFile(staged.files[0]!.path));
  const other = { ...task, workspaceIdentity: "remote:ssh:two:/same/path", remoteSessionId: "remote-two" };
  assert.deepEqual(await owner.list({ sessionId: upload.sessionId, task: other }), []);
  assert.equal((await owner.send({ sessionId: upload.sessionId, requestId: upload.requestId, task: other })).ok, false);
  assert.equal((await owner.list({ sessionId: upload.sessionId, task })).length, 1);
  assert.equal((await owner.dismiss({ sessionId: upload.sessionId, requestId: upload.requestId, task })).ok, true);
  const held = await readdir(join(remote, "inbox", "held"), { recursive: true });
  assert.deepEqual(held, []);
  await assert.rejects(stageCollabInboxUpload(upload, task, undefined), /cannot transfer/);
});
