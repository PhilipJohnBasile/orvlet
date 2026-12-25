import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
const [modulePath, dbPath, sessionId] = process.argv.slice(2);
const { SqliteSessionStore } = await import(pathToFileURL(modulePath!).href);
const store = new SqliteSessionStore({ dbPath });
await store.getSession(sessionId);
await store.updateSession({ id: sessionId, title: "Owned by disposable writer" });
process.stdout.write('ready\n');
const input = createInterface({ input: process.stdin });
for await (const line of input) {
  if (line === "crash") process.exit(0); // Deliberately leaves a dead-process admission record.
  if (line === "close") {
    store.close(); input.close(); break;
  }
  if (line === "write") {
    await store.updateSession({ id: sessionId, title: "Still writing" });
    process.stdout.write('written\n');
  }
}
