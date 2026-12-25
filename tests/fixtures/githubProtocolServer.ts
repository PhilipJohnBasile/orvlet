// A scripted GitHub for tests that drive the real GitHub CLI (`gh`) (ledger row 797).
//
// gh treats the host `github.localhost` as a local GitHub: it sends GraphQL to
// `http://api.github.localhost/graphql` and Git to `http://github.localhost/<owner>/<repo>.git`.
// Tests point `http_proxy`/`HTTP_PROXY` at this server on 127.0.0.1, so every request gh and Git
// make arrives here as a proxied absolute-URI request and nothing leaves this Mac:
// - GraphQL `repository(owner, name) { pullRequest(number) { ... } }` is answered from the scripted
//   pull requests (every field Orvlet and `gh pr checkout` read);
// - Git smart HTTP is served by `git http-backend` from bare repositories in a temporary folder
//   (a pull request's head is published as `refs/pull/<n>/head`, as GitHub does).
// Every request is recorded so a test can check what gh asked for. Pushes are refused (403).
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface ScriptedPullRequest {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly author: string;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly baseRefName: string;
  readonly isCrossRepository: boolean;
  readonly headOwner: string;
  readonly additions: number;
  readonly deletions: number;
  readonly files: ReadonlyArray<{ path: string; additions: number; deletions: number }>;
}

export interface RecordedGitHubRequest {
  readonly method: string;
  readonly url: string;
  readonly authorized: boolean;
  readonly graphqlOperation?: string;
  readonly variables?: Record<string, unknown>;
}

export interface ScriptedGitHub {
  readonly proxyUrl: string;
  readonly requests: RecordedGitHubRequest[];
  close(): Promise<void>;
}

const API_HOST = "api.github.localhost";
const GIT_HOST = "github.localhost";

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function pullRequestNode(pr: ScriptedPullRequest) {
  return {
    id: `PR_${pr.owner}_${pr.repo}_${pr.number}`,
    number: pr.number,
    title: pr.title,
    body: pr.body,
    url: `https://${GIT_HOST}/${pr.owner}/${pr.repo}/pull/${pr.number}`,
    state: "OPEN",
    isDraft: false,
    closed: false,
    merged: false,
    author: { __typename: "User", id: `U_${pr.author}`, login: pr.author, name: pr.author },
    headRefName: pr.headRefName,
    headRefOid: pr.headRefOid,
    baseRefName: pr.baseRefName,
    isCrossRepository: pr.isCrossRepository,
    maintainerCanModify: false,
    headRepositoryOwner: { id: `U_${pr.headOwner}`, login: pr.headOwner },
    headRepository: { id: `R_${pr.headOwner}_${pr.repo}`, name: pr.repo },
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.files.length,
    files: {
      totalCount: pr.files.length,
      nodes: pr.files,
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  };
}

/** Starts the scripted GitHub; `gitProjectRoot` holds `<owner>/<repo>.git` bare repositories. */
export async function startScriptedGitHub(options: {
  readonly gitProjectRoot: string;
  readonly pullRequests: readonly ScriptedPullRequest[];
}): Promise<ScriptedGitHub> {
  const requests: RecordedGitHubRequest[] = [];

  async function graphql(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const parsed = JSON.parse((await readBody(request)).toString("utf8")) as {
      query?: string;
      variables?: Record<string, unknown>;
    };
    const operation = /\b(?:query|mutation)\s+(\w+)/u.exec(parsed.query ?? "")?.[1] ?? "anonymous";
    requests.push({ method: "POST", url: `http://${API_HOST}/graphql`, authorized: Boolean(request.headers.authorization), graphqlOperation: operation });
    response.setHeader("content-type", "application/json");
    if (/\bmutation\b/u.test(parsed.query ?? "")) {
      response.end(JSON.stringify({ errors: [{ message: "The scripted GitHub accepts no changes." }] }));
      return;
    }
    const variables = parsed.variables ?? {};
    const owner = String(variables.owner ?? "");
    const repo = String(variables.repo ?? variables.name ?? "");
    const number = Number(variables.pr_number ?? variables.number);
    requests[requests.length - 1] = { ...requests[requests.length - 1]!, variables };
    if (!Number.isInteger(number)) {
      // A repository lookup (for example a fork's head repository): name, owner and default branch.
      const known = options.pullRequests.find(
        (entry) => entry.repo === repo && (entry.owner === owner || entry.headOwner === owner),
      );
      response.end(JSON.stringify(
        known
          ? { data: { repository: { id: `R_${owner}_${repo}`, name: repo, owner: { login: owner }, defaultBranchRef: { name: known.baseRefName }, viewerPermission: "READ" } } }
          : { data: { repository: null }, errors: [{ type: "NOT_FOUND", message: `Could not resolve to a Repository with the name '${owner}/${repo}'.` }] },
      ));
      return;
    }
    const pr = options.pullRequests.find((entry) => entry.owner === owner && entry.repo === repo && entry.number === number);
    if (!pr) {
      response.end(JSON.stringify({
        data: { repository: null },
        errors: [{ type: "NOT_FOUND", message: `Could not resolve to a PullRequest with the number of ${number}.` }],
      }));
      return;
    }
    response.end(JSON.stringify({
      data: {
        repository: {
          id: `R_${owner}_${repo}`,
          name: repo,
          owner: { login: owner },
          defaultBranchRef: { name: pr.baseRefName },
          pullRequest: pullRequestNode(pr),
        },
      },
    }));
  }

  async function gitHttpBackend(request: IncomingMessage, url: URL, response: ServerResponse): Promise<void> {
    const service = url.searchParams.get("service");
    requests.push({ method: request.method ?? "GET", url: url.href, authorized: Boolean(request.headers.authorization) });
    if (service === "git-receive-pack" || url.pathname.endsWith("/git-receive-pack")) {
      response.writeHead(403, { "content-type": "text/plain" });
      response.end("The scripted GitHub refuses pushes.\n");
      return;
    }
    const body = await readBody(request);
    const child = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_PROJECT_ROOT: options.gitProjectRoot,
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.replace(/^\?/u, ""),
        REQUEST_METHOD: request.method ?? "GET",
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        CONTENT_LENGTH: String(body.length),
        HTTP_CONTENT_ENCODING: String(request.headers["content-encoding"] ?? ""),
        GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
        REMOTE_ADDR: "127.0.0.1",
        SERVER_PROTOCOL: "HTTP/1.1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const output: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.stderr.resume();
    child.stdin.end(body);
    await once(child, "close");
    const raw = Buffer.concat(output);
    const separator = raw.indexOf("\r\n\r\n");
    const headerText = separator >= 0 ? raw.subarray(0, separator).toString("latin1") : "";
    const payload = separator >= 0 ? raw.subarray(separator + 4) : raw;
    let status = 200;
    const headers: Record<string, string> = {};
    for (const line of headerText.split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") status = Number.parseInt(value, 10) || 500;
      else headers[name] = value;
    }
    response.writeHead(status, headers);
    response.end(payload);
  }

  const server: Server = createServer((request, response) => {
    let url: URL;
    try {
      url = new URL(request.url ?? "", `http://${request.headers.host ?? "invalid"}`);
    } catch {
      response.writeHead(400).end();
      return;
    }
    const done = (error: unknown) => {
      if (!response.headersSent) response.writeHead(500, { "content-type": "text/plain" });
      response.end(String(error));
    };
    if (url.hostname === API_HOST && url.pathname === "/graphql" && request.method === "POST") {
      graphql(request, response).catch(done);
      return;
    }
    if (url.hostname === GIT_HOST) {
      gitHttpBackend(request, url, response).catch(done);
      return;
    }
    // Anything else (a REST route, another host) is recorded and refused, never forwarded.
    requests.push({ method: request.method ?? "GET", url: url.href, authorized: Boolean(request.headers.authorization) });
    request.resume();
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ message: "Not Found" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    proxyUrl: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
