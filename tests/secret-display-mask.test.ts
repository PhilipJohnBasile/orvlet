// Run with TSX_TSCONFIG_PATH=packages/ui/tsconfig.json node --import tsx --test tests/secret-display-mask.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { maskSecretsForDisplay, secretDisplayText, SECRET_DISPLAY_MASK } from "../packages/shared/src/secret-display-mask.ts";
import { handleSecretsCommand, resetTuiSecretDisplayForTests, tuiSecretText } from "../apps/orvlet-cli/packages/tui/src/app-secret-display.ts";
import { ExecuteToolCallBlock } from "../packages/ui/src/ToolCallBlocks/renderers/execute.tsx";
import { OrvletIntlProvider } from "../packages/ui/src/i18n/IntlProvider.tsx";

const secret = "sk-proj-Q7rT2mX9vLp4Kd8Wz3Hn6Yb1";

test("secrets are masked by value while names and source text remain available for explicit reveal", () => {
  for (const text of [`API_KEY=${secret} command`, `command --password 'something-secret'`, `Authorization: Bearer ${secret}`, 'https://user:password123@example.com/path', '-----BEGIN PRIVATE KEY-----\nYWJjZGVmZ2hpamtsbW5vcA==\n-----END PRIVATE KEY-----']) {
    const masked = maskSecretsForDisplay(text);
    assert.ok(masked.masked > 0, text);
    assert.ok(masked.text.includes(SECRET_DISPLAY_MASK));
    assert.notEqual(masked.text, text);
    assert.equal(secretDisplayText(text, true), text);
    assert.equal(secretDisplayText(text, false), masked.text);
  }
  assert.equal(maskSecretsForDisplay(`API_KEY=${secret}`).text, `API_KEY=${SECRET_DISPLAY_MASK}`);
  assert.equal(maskSecretsForDisplay('NODE_ENV=test TOKEN=$TOKEN --password <placeholder>').masked, 0);
});

test("TUI reveal requires two timely confirmations and hide returns to masking", () => {
  resetTuiSecretDisplayForTests();
  const text = `TOKEN=${secret}`;
  assert.ok(!tuiSecretText(text).includes(secret));
  assert.equal(handleSecretsCommand('/secrets show', 100)?.changed, false);
  assert.ok(!tuiSecretText(text).includes(secret));
  assert.equal(handleSecretsCommand('/secrets show', 30_101)?.changed, false, 'expired confirmation stays masked');
  assert.equal(handleSecretsCommand('/secrets show', 30_102)?.changed, true);
  assert.equal(tuiSecretText(text), text);
  assert.equal(handleSecretsCommand('/secrets hide', 30_103)?.changed, true);
  assert.ok(!tuiSecretText(text).includes(secret));
  assert.equal(handleSecretsCommand('/other'), undefined);
  resetTuiSecretDisplayForTests();
});

function card(title: string, output?: string) {
  return renderToStaticMarkup(createElement(OrvletIntlProvider, null, createElement(ExecuteToolCallBlock, {
    toolCallNode: { toolCall: { toolId: `secret-${output ? 'output' : 'title'}`, title, kind: 'execute', status: 'completed', input: {}, output } },
    isRunning: false, forceOpen: true, statusLabel: 'Completed',
  } as never)));
}

test("a title-only secret is masked in the real Bash summary and offers reveal", () => {
  const html = card(`TOKEN=${secret}`);
  assert.ok(!html.includes(secret), 'neither the visible title nor tooltip may expose the value');
  assert.ok(html.includes(SECRET_DISPLAY_MASK));
  assert.match(html, /data-testid="secret-reveal"/);
});

test("the real Bash card masks its output and counts repeated title/output text once", () => {
  const html = card(`TOKEN=${secret}`, `TOKEN=${secret}`);
  assert.ok(!html.includes(secret));
  assert.match(html, /data-testid="secret-reveal"/);
  assert.match(html, /1 secret hidden/);
});

test("explicit equals-form secret flag masks its complete minus-prefixed value once", () => {
  const source = "databasecli --password=-alpha123 --verbose";
  const result = maskSecretsForDisplay(source);
  assert.equal(result.text, `databasecli --password=${SECRET_DISPLAY_MASK} --verbose`);
  assert.equal(result.masked, 1);
  assert.equal(secretDisplayText(source, true), source);
  assert.equal(source, "databasecli --password=-alpha123 --verbose");
});

test("missing-value next flags, variable references, placeholders and ordinary flags stay visible", () => {
  for (const source of [
    "databasecli --password --verbose",
    "databasecli --password\t--verbose",
    "databasecli --password   --verbose",
    "databasecli --password -alpha123",
    "databasecli --password=$PASSWORD",
    "databasecli --password=<placeholder>",
    "databasecli --password=redacted",
    "databasecli --password=--------",
    "databasecli --password=",
    "databasecli --ordinary=-alpha123",
  ]) {
    assert.deepEqual(maskSecretsForDisplay(source), { text: source, masked: 0 }, source);
  }
});

test("quoted minus-prefixed values and explicit next-flag-shaped literals preserve their boundaries", () => {
  for (const [source, expected] of [
    ["databasecli --password='-alpha123'", `databasecli --password='${SECRET_DISPLAY_MASK}'`],
    ['databasecli --password="-alpha123"', `databasecli --password="${SECRET_DISPLAY_MASK}"`],
    ["databasecli --password '-alpha123'", `databasecli --password '${SECRET_DISPLAY_MASK}'`],
    ['databasecli --password "-alpha123"', `databasecli --password "${SECRET_DISPLAY_MASK}"`],
    ["databasecli --password=--verbose", `databasecli --password=${SECRET_DISPLAY_MASK}`],
    ["databasecli --password=-alpha123; echo done", `databasecli --password=${SECRET_DISPLAY_MASK}; echo done`],
  ] as const) {
    assert.deepEqual(maskSecretsForDisplay(source), { text: expected, masked: 1 }, source);
  }
});

test("equals-form minus values use the existing Bash and TUI display projections", () => {
  const source = "databasecli --password=-alpha123";
  const html = card(source);
  assert.ok(!html.includes("-alpha123"));
  assert.ok(html.includes(`--password=${SECRET_DISPLAY_MASK}`));
  assert.match(html, /data-testid="secret-reveal"/);
  assert.match(html, /1 secret hidden/);
  resetTuiSecretDisplayForTests();
  try {
    assert.equal(tuiSecretText(source), `databasecli --password=${SECRET_DISPLAY_MASK}`);
    assert.equal(handleSecretsCommand("/secrets show", 100)?.changed, false);
    assert.ok(!tuiSecretText(source).includes("-alpha123"));
    assert.equal(handleSecretsCommand("/secrets show", 101)?.changed, true);
    assert.equal(tuiSecretText(source), source);
    assert.equal(handleSecretsCommand("/secrets hide", 102)?.changed, true);
    assert.ok(!tuiSecretText(source).includes("-alpha123"));
  } finally {
    resetTuiSecretDisplayForTests();
  }
});

test("a secret-named assignment at the start of a quoted shell argument is masked (row 1396 pty finding)", () => {
  const value = "Zq7xV9mK2pL4wN8t";
  for (const [source, expected] of [
    [`echo "password=${value}" >&2; exit 3`, `echo "password=${SECRET_DISPLAY_MASK}" >&2; exit 3`],
    [`printf '%s' 'API_TOKEN=${value}'`, `printf '%s' 'API_TOKEN=${SECRET_DISPLAY_MASK}'`],
  ] as const) {
    assert.deepEqual(maskSecretsForDisplay(source), { text: expected, masked: 1 }, source);
  }
  assert.deepEqual(maskSecretsForDisplay('echo "MODE=production"'), { text: 'echo "MODE=production"', masked: 0 });
});

test("an assignment after a literal \\n, \\r or \\t escape in a quoted printf string is masked; ordinary text is not", () => {
  const value = "fixture-secret-value-4f9a2c7e81";
  for (const escape of ["\\n", "\\r", "\\t"]) {
    const command = `printf 'tests passed: 3${escape}API_TOKEN=${value}${escape}'`;
    const masked = maskSecretsForDisplay(command);
    assert.ok(masked.masked > 0, command);
    assert.ok(!masked.text.includes(value), masked.text);
    assert.ok(masked.text.startsWith("printf 'tests passed: 3"), masked.text);
    assert.ok(masked.text.includes(`API_TOKEN=${SECRET_DISPLAY_MASK}`), masked.text);
  }
  const doubleQuoted = maskSecretsForDisplay(`echo -e "ok\\npassword=${value}"`);
  assert.ok(!doubleQuoted.text.includes(value), doubleQuoted.text);
  // Without the backslash a letter is not a boundary, and plain prose and code stay as written.
  for (const plain of [
    "returnTOKEN=abc is part of a word",
    "printf 'line one\\nline two\\n'",
    "the answer is\\nnot a secret",
    "echo 'width=120\\nheight=80'",
  ]) {
    assert.deepEqual(maskSecretsForDisplay(plain), { text: plain, masked: 0 }, plain);
  }
});
