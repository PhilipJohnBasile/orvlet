// specs/terminal-workbench.md, "Workflows": Markdown workflows with {{PARAMETER}} placeholders.
import assert from "node:assert/strict";
import test from "node:test";
import {
  parseRunbookMarkdown,
  extractParameterNames,
  filterRunbooks,
  renderParameterizedCode,
  unresolvedParameters,
  BUILTIN_SHELL_RUNBOOKS,
} from "../packages/shared/src/shellRunbooks.js";

test("extractParameterNames: {{NAME}} parameters in order, ${NAME} is shell syntax", () => {
  const code = `
echo "Port: {{PORT}}"
curl http://localhost:{{PORT}}/api
export DIR="\${TARGET_DIR}"
echo "Deploying {{APP_NAME}} to \${TARGET_DIR}"
docker inspect x --format '{{.State.Status}}'
`;
  assert.deepEqual(extractParameterNames(code), ["PORT", "APP_NAME"]);
});

test("renderParameterizedCode: values, then defaults, else the placeholder stays", () => {
  const code = "node server.js --port {{PORT}} --env {{ENV}} --dir ${DIR}";
  assert.equal(
    renderParameterizedCode(code, { PORT: "8080", ENV: "production" }, { PORT: "3000" }),
    "node server.js --port 8080 --env production --dir ${DIR}",
  );
  const partial = renderParameterizedCode(code, { ENV: "" }, { PORT: "3000" });
  assert.equal(partial, "node server.js --port 3000 --env {{ENV}} --dir ${DIR}");
  assert.deepEqual(unresolvedParameters(partial), ["ENV"]);
});

test("parseRunbookMarkdown: front matter, heading, description and shell blocks", () => {
  const md = `---
title: Smoke test
description: Check a port and a disk.
tags: [Diagnostics, ports, "bad tag!"]
parameters:
  PORT: Port to probe | 8080
  MOUNT_PATH: Disk to show
---
# Ignored heading
First paragraph.

\`\`\`bash
nc -z 127.0.0.1 {{PORT}}
\`\`\`

\`\`\`python
print("not a shell step")
\`\`\`

\`\`\`sh
df -h {{MOUNT_PATH}}
\`\`\`
`;
  const runbook = parseRunbookMarkdown(md, "test-rb", "Fallback Title");
  assert.equal(runbook.title, "Smoke test");
  assert.equal(runbook.description, "Check a port and a disk.");
  assert.deepEqual(runbook.tags, ["diagnostics", "ports"]);
  assert.equal(runbook.blocks.length, 2);
  assert.deepEqual(runbook.blocks[0]!.parameters, ["PORT"]);
  assert.deepEqual(runbook.parameters, [
    { name: "PORT", description: "Port to probe", defaultValue: "8080" },
    { name: "MOUNT_PATH", description: "Disk to show", defaultValue: "" },
  ]);

  const plain = parseRunbookMarkdown("# Deploy\nShip it\nnow.\n\n```bash\necho {{X}}\n```\n", "p");
  assert.equal(plain.title, "Deploy");
  assert.equal(plain.description, "Ship it now.");
  assert.deepEqual(plain.parameters, [{ name: "X", description: undefined, defaultValue: "" }]);
});

test("filterRunbooks and built-in workflows", () => {
  assert.ok(BUILTIN_SHELL_RUNBOOKS.length >= 3);
  for (const runbook of BUILTIN_SHELL_RUNBOOKS) {
    assert.ok(runbook.blocks.length > 0, runbook.title);
    assert.ok(runbook.parameters.every((parameter) => parameter.defaultValue), runbook.title);
  }
  assert.deepEqual(filterRunbooks(BUILTIN_SHELL_RUNBOOKS, "git prune").map((runbook) => runbook.id), ["builtin-git-maintenance"]);
  assert.deepEqual(filterRunbooks(BUILTIN_SHELL_RUNBOOKS, "docker").map((runbook) => runbook.id), ["builtin-container-inspect"]);
  const docker = BUILTIN_SHELL_RUNBOOKS.find((runbook) => runbook.id === "builtin-container-inspect")!;
  assert.deepEqual(docker.parameters.map((parameter) => parameter.name), ["CONTAINER_NAME", "TAIL_LINES"]);
});
