// Fake GitHub CLI for review acceptance (rows 1407, 1408). Loopback only: it answers from canned data in
// FAKE_GH_DIR, logs every argument list, and records the one review POST body. It never contacts GitHub.
const fs = require("node:fs");
const path = require("node:path");

const dir = process.env.FAKE_GH_DIR;
const args = process.argv.slice(2);
const joined = args.join(" ");
fs.appendFileSync(path.join(dir, "gh.log"), `${joined.replace(/\s+/gu, " ").slice(0, 400)}\n`);
const data = JSON.parse(fs.readFileSync(path.join(dir, "data.json"), "utf8"));
const out = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (args[0] === "--version") {
  process.stdout.write("gh version 2.50.0 (fake)\n");
} else if (args[0] === "auth") {
  process.stdout.write("Logged in (fake)\n");
} else if (args[0] === "pr" && args[1] === "view") {
  const pr = data.prs.find((entry) => String(entry.number) === args[2] || entry.headRefName === args[2]);
  if (!pr) {
    process.stderr.write("no pull requests found for branch\n");
    process.exit(1);
  }
  out(pr);
} else if (args[0] === "pr" && args[1] === "list") {
  const file = path.join(dir, "open-prs.json");
  out(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : data.prs);
} else if (args[0] === "pr" && args[1] === "diff") {
  process.stdout.write(data.prDiff ?? "");
} else if (args[0] === "pr" && args[1] === "checks") {
  out([]);
} else if (args[0] === "api" && args[1] === "graphql") {
  const search = args.find((value) => value.startsWith("search="));
  if (joined.includes("OrvletReviewInbox")) {
    fs.appendFileSync(path.join(dir, "searches.log"), `${search}\n`);
    const nodes = search?.includes("review-requested:@me")
      ? data.inbox
      : search?.includes("assignee:@me")
        ? data.inbox.slice(0, 1)
        : [];
    out({ data: { search: { nodes } } });
  } else if (joined.includes("OrvletPullRequestReviewFiles")) {
    out({ data: { repository: { pullRequest: { files: { nodes: data.viewedFiles, pageInfo: { hasNextPage: false, endCursor: null } } } } } });
  } else {
    out({ data: {} });
  }
} else if (args[0] === "api" && args.at(-1) === "user") {
  out({ login: data.login ?? "tess" });
} else if (args[0] === "api" && joined.includes("issues/comments")) {
  const file = path.join(dir, "comments.json");
  out(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : []);
} else if (args[0] === "api" && Array.isArray(data.issues) && /repos\/\S+\/issues\/(\d+)/u.test(joined)) {
  // Issue detail (row 1411): repos/<owner>/<repo>/issues/<number>.
  const number = Number(/repos\/\S+\/issues\/(\d+)/u.exec(joined)[1]);
  const issue = data.issues.find((entry) => entry.number === number);
  if (!issue) {
    process.stderr.write("HTTP 404: Not Found\n");
    process.exit(1);
  }
  out(issue);
} else if (args[0] === "api" && Array.isArray(data.issues) && /repos\/\S+\/issues\b/u.test(joined)) {
  out(data.issues);
} else if (args[0] === "api" && args.includes("--method=POST")) {
  const input = fs.readFileSync(0, "utf8");
  fs.writeFileSync(path.join(dir, "review-post.json"), input);
  fs.appendFileSync(path.join(dir, "posts.log"), `${args.find((value) => value.includes("/reviews"))}\n`);
  out({ id: 99, state: "COMMENTED", html_url: "https://github.com/acme/widgets/pull/7#pullrequestreview-99" });
} else if (args[0] === "api" && joined.includes("/files")) {
  out([data.diffFiles]);
} else if (args[0] === "api") {
  out([]);
} else {
  process.stderr.write(`unexpected: ${joined}\n`);
  process.exit(2);
}
