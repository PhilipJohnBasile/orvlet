/**
 * Example 2: ProxyChannel — a zero-boilerplate service proxy
 *
 * Compared with Example 1's hand-written CalculatorChannel, this uses ProxyChannel:
 * one line can expose a service to the channel and then recover the service.
 *
 * This is how VS Code's hundreds of services easily communicate across process boundaries.
 */

import {
  Emitter,
  Event,
  DisposableStore,
  ChannelServer,
  ChannelClient,
  ProxyChannel,
  createQueuePair,
} from "../src/index.js";

// ============================================================================
// Service interface definition and implementation
// ============================================================================

/** File System Service Interface */
interface IFileService {
  onDidChangeFile: Event<{ path: string; type: string }>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  listFiles(dir: string): Promise<string[]>;
}

/** Implementation of the simulated file system */
class InMemoryFileService implements IFileService {
  private files = new Map<string, string>();
  private readonly _onDidChangeFile = new Emitter<{ path: string; type: string }>();
  readonly onDidChangeFile = this._onDidChangeFile.event;

  async readFile(path: string): Promise<string> {
    const content = this.files.get(path);
    if (content === undefined) {
      throw new Error(`File not found: ${path}`);
    }
    return content;
  }

  async writeFile(path: string, content: string): Promise<void> {
    const isNew = !this.files.has(path);
    this.files.set(path, content);
    this._onDidChangeFile.fire({
      path,
      type: isNew ? "created" : "changed",
    });
  }

  async listFiles(dir: string): Promise<string[]> {
    return [...this.files.keys()].filter((p) => p.startsWith(dir));
  }
}

// ============================================================================
// Presentation ProxyChannel
// ============================================================================

async function main() {
  const [protocolA, protocolB] = createQueuePair();
  const disposables = new DisposableStore();

  // ========== server ==========
  const fileService = new InMemoryFileService();

  // The Code: Take service becoming channel!
  // ProxyChannel.fromService It will be automatic:
  // - the readFile, writeFile, listFiles Shoted by call
  // - the onDidChangeFile Shoted by listen
  const channel = ProxyChannel.fromService<string>(fileService, disposables);

  const server = new ChannelServer(protocolB, "server");
  server.registerChannel("fileService", channel);

  // ========== client ==========
  const client = new ChannelClient(protocolA);
  await Event.toPromise(client.onDidInitialize);

  // The Code: Take channel Restore to a safe type service!
  // Use of ES6 Proxy, Called remoteFS.readFile(...) It will automatically become channel.call('readFile', [...])
  const remoteFS = ProxyChannel.toService<IFileService>(client.getChannel("fileService"));

  // ========== Use the remote service (like the local method!)==========
  console.log("--- ProxyChannel Demo ---");
  console.log("(NOTE: All calls are ordered → Transmitted → The Anti-Series)\n");

  // Monitoring the document changes
  const eventDisposable = remoteFS.onDidChangeFile((e) => {
    console.log(`  [file event] ${e.type}: ${e.path}`);
  });

  // Write in the document
  await remoteFS.writeFile("/src/main.ts", 'console.log("hello")');
  await remoteFS.writeFile("/src/util.ts", "export function add(a, b) { return a + b; }");
  await remoteFS.writeFile("/src/main.ts", 'console.log("hello world")'); // Modified

  // Read the documents
  const content = await remoteFS.readFile("/src/main.ts");
  console.log(`\nreadFile('/src/main.ts') = "${content}"`);

  // List of documents
  const files = await remoteFS.listFiles("/src");
  console.log(`listFiles('/src') = ${JSON.stringify(files)}`);

  // Testing error disclosure
  try {
    await remoteFS.readFile("/nonexistent");
  } catch (err: any) {
    console.log(`readFile('/nonexistent') → Error: ${err.message}`);
  }

  // clean up
  eventDisposable.dispose();
  client.dispose();
  server.dispose();
  disposables.dispose();

  console.log("\nDone!");
}

main().catch(console.error);
