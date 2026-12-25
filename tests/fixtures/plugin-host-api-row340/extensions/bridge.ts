// The plugin's extension (specs/extensions.md; specs/plugin-surfaces.md, "HTTP routes" and "Plugin
// database"): a loopback route that stores notes a local program posts, a route that lists them,
// and a read-only tool that returns them (shown by the plugin's "Notes view").
export default async function (orvlet: any) {
  // Idempotent: Settings' listing runs this load function too.
  await orvlet.database.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  orvlet.registerRoute({
    method: "POST",
    path: "/notes",
    handler: async (request: { body: string }) => {
      const body = request.body.trim();
      if (!body) return { status: 400, body: { error: "A note needs text." } };
      const result = await orvlet.database.exec("INSERT INTO notes (body) VALUES (?)", [body.slice(0, 2000)]);
      return { status: 201, body: { id: result.lastInsertRowid } };
    },
  });
  orvlet.registerRoute({
    method: "GET",
    path: "/notes",
    handler: async () => ({ body: (await orvlet.database.query("SELECT id, body FROM notes ORDER BY id")).rows }),
  });
  orvlet.registerTool({
    name: "notes",
    description: "Lists the notes that local programs posted to the host-api-demo plugin.",
    inputSchema: { type: "object", properties: {} },
    rating: "read",
    handler: async () => {
      const { rows } = await orvlet.database.query("SELECT body FROM notes ORDER BY id");
      return { content: JSON.stringify(rows) };
    },
  });
}
