// Test fixture only (row 1620): one loopback HTTP server that forwards `/wechat/*` to the iLink
// double and `/feishu/*` to the Feishu double, so the app's single test base URL
// (`ORVLET_MESSAGING_CHANNELS_TEST_API_BASE_URL`, `<base>/<platform>`) reaches both. WebSocket
// upgrades are not forwarded: the Feishu double hands out its own loopback `ws:` URL.
import { createServer, request as httpRequest } from "node:http";

export async function startBotChannelPrefixRouter(targets) {
  const routes = Object.entries(targets).map(([prefix, baseUrl]) => ({ prefix: `/${prefix}`, target: new URL(baseUrl) }));
  const forwarded = [];
  const server = createServer((req, res) => {
    const route = routes.find((entry) => req.url === entry.prefix || req.url?.startsWith(`${entry.prefix}/`) || req.url?.startsWith(`${entry.prefix}?`));
    if (!route) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no route" }));
      return;
    }
    const path = req.url.slice(route.prefix.length) || "/";
    forwarded.push({ prefix: route.prefix, method: req.method, path: path.split("?")[0] });
    const headers = { ...req.headers, host: route.target.host };
    const upstream = httpRequest(
      { hostname: route.target.hostname, port: route.target.port, path, method: req.method, headers },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.on("aborted", () => upstream.destroy());
    req.pipe(upstream);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    forwarded,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
