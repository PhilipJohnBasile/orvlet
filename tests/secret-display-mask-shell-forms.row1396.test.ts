// Run with: pnpm exec tsx --test tests/secret-display-mask-shell-forms.row1396.test.ts
// Display masking of shell and terminal forms found by the row 1396 review probe
// (specs/secret-display-masking.md, "What is masked"): escapes, zero-width and full-width text,
// URL query tokens, quoted/escaped/multi-line values, spaced assignments, curl -u, mysql -p,
// extra secret names, and no over-masking of the command after a separator.
import assert from "node:assert/strict";
import test from "node:test";
import { maskSecretsForDisplay, SECRET_DISPLAY_MASK as M } from "../packages/shared/src/secret-display-mask.ts";

const S = "Zq7xV9mK2pL4wN8t";

function assertHidden(source: string): string {
  const { text, masked } = maskSecretsForDisplay(source);
  assert.ok(masked >= 1, `nothing masked: ${JSON.stringify(source)}`);
  for (const part of [S, S.slice(0, 8), S.slice(8)]) {
    assert.ok(!text.includes(part), `leak in ${JSON.stringify(source)} -> ${JSON.stringify(text)}`);
  }
  return text;
}

test("quoted, escaped, multi-line, backtick and spaced assignment values are masked", () => {
  assert.equal(assertHidden(`PASSWORD="ab\\"${S}"`), `PASSWORD="${M}"`);
  assert.equal(assertHidden(`PASSWORD=ab\\ ${S}`), `PASSWORD=${M}`);
  assert.equal(assertHidden(`echo "password=abc ${S}"`), `echo "password=${M}"`);
  assert.equal(assertHidden(`PASSWORD="line1\n${S}"`), `PASSWORD="${M}"`);
  assert.equal(assertHidden(`PASSWORD=\`echo ${S}\``), `PASSWORD=\`${M}\``);
  assert.equal(assertHidden(`password = ${S}`), `password = ${M}`);
  assert.equal(assertHidden(`password\t=\t${S}`), `password\t=\t${M}`);
  assert.equal(assertHidden(`echo "password=${S}" >&2; exit 3`), `echo "password=${M}" >&2; exit 3`);
});

test("terminal colour codes, zero-width and full-width characters do not hide a secret from detection", () => {
  assert.equal(assertHidden(`\u001b[31mpassword=${S}\u001b[0m`), `\u001b[31mpassword=${M}\u001b[0m`);
  assert.equal(assertHidden(`\u001b[31mPASSWORD\u001b[0m=${S}`), `\u001b[31mPASSWORD\u001b[0m=${M}`);
  assert.equal(assertHidden(`password=\u001b[1m${S}\u001b[0m`), `password=\u001b[1m${M}\u001b[0m`);
  assert.equal(assertHidden(`pass\u200Bword=${S}`), `pass\u200Bword=${M}`);
  assert.equal(assertHidden(`\uFF30\uFF21\uFF33\uFF33\uFF37\uFF2F\uFF32\uFF24=${S}`), `\uFF30\uFF21\uFF33\uFF33\uFF37\uFF2F\uFF32\uFF24=${M}`);
  assert.equal(assertHidden(`password\uFF1A${S}`), `password\uFF1A${M}`);
});

test("URL query tokens, curl -u and mysql -p passwords are masked", () => {
  assert.equal(assertHidden(`curl "https://api.example.com/v1?token=${S}&x=1"`), `curl "https://api.example.com/v1?token=${M}&x=1"`);
  assert.equal(assertHidden(`curl https://api.example.com/v1?api_key=${S}`), `curl https://api.example.com/v1?api_key=${M}`);
  assertHidden(`https://example.com/cb#x?access_token=${S}`);
  assert.equal(assertHidden(`curl -u admin:${S} https://x`), `curl -u admin:${M} https://x`);
  assert.equal(assertHidden(`mysql -pZq7xV9mK2pL4wN8t`), `mysql -p${M}`);
});

test("extra secret names and the space-separated form are masked", () => {
  for (const name of ["db_pass", "GITHUB_PAT", "secret_key_base"]) {
    assert.equal(assertHidden(`${name}=${S}`), `${name}=${M}`);
  }
  assert.equal(assertHidden(`set password ${S}`), `set password ${M}`);
  assert.equal(assertHidden(`password ${S}`), `password ${M}`);
});

test("the command after a separator stays readable", () => {
  assert.equal(assertHidden(`PASSWORD=${S};echo hi`), `PASSWORD=${M};echo hi`);
  assert.equal(assertHidden(`PASSWORD=${S}&&echo hi`), `PASSWORD=${M}&&echo hi`);
});

test("ordinary commands and prose are not masked", () => {
  for (const source of [
    `echo "MODE=production"`,
    "TOKEN=$(cat ~/.token) cmd",
    "mkdir -p build/output",
    "docker run -u 1000:1000 image",
    "git push -u origin main",
    "Open your password manager to continue.",
    "the token expired yesterday",
    "COMPAT=legacy-mode",
    "curl https://example.com/search?q=hello&page=2",
    "a == b",
    `password=${S.slice(0, 5)}`,
  ]) {
    assert.deepEqual(maskSecretsForDisplay(source), { text: source, masked: 0 }, source);
  }
});

// Review round 3 (probe1396b): command arguments, cookies, URL fragments and signatures, next-line
// config values, XML, hash rockets, ANSI-C quoting, confusable letters, URL-encoded `=`, and
// variable indirection. Each must hide every part of the secret.
const ROUND3_LEAKS = [
  `redis-cli -a ${S} ping`,
  `sshpass -p ${S} ssh host`,
  `htpasswd -b file user ${S}`,
  `htpasswd -nb user ${S}`,
  `npm config set //registry.npmjs.org/:_authToken ${S}`,
  `//registry.npmjs.org/:_authToken=${S}`,
  `gh auth login --with-token <<< ${S}`,
  `echo ${S} | docker login -u me --password-stdin`,
  `docker login -u me -p ${S}`,
  `kubectl create secret generic s --from-literal=password=${S}`,
  `"password":\n  "${S}"`,
  `password:\n  ${S}`,
  `private_key: |\n  ${S}\n  ${S}`,
  `<password>${S}</password>`,
  `<add key="ApiKey" value="${S}"/>`,
  `password => '${S}'`,
  `PASSWORD=$'${S}'`,
  `passwοrd=${S}`,
  `pаssword=${S}`,
  `token%3D${S}`,
  `https://x/#access_token=${S}&token_type=bearer`,
  `https://x/?X-Amz-Signature=${S}${S}`,
  `curl -H "Cookie: session=${S}" x`,
  `Set-Cookie: sessionid=${S}; Path=/`,
  `x="${S}" password=$x`,
];

test("round 3 leak forms are masked", () => {
  for (const source of ROUND3_LEAKS) assertHidden(source);
  assert.equal(maskSecretsForDisplay(`Set-Cookie: sessionid=${S}; Path=/`).text, `Set-Cookie: sessionid=${M}; Path=/`);
  assert.equal(maskSecretsForDisplay(`redis-cli -a ${S} ping`).text, `redis-cli -a ${M} ping`);
});

test("code expressions after a spaced = and other ordinary text are not masked", () => {
  for (const source of [
    "const token = createToken(user);",
    "const apiKey = process.env.API_KEY;",
    'password = request.form["password"]',
    'if [ "$PASSWORD" = "" ]; then exit 1; fi',
    "def check_password(password_hash, candidate):",
    "token_count = len(tokens)",
    "max_tokens = 4096",
    'secret_name = "db-credentials"',
    "https://example.com/search?key=value&page=2",
    "password reset email sent to user",
    "The password field is required",
    "--password-file /run/secrets/db",
    "mysql -p -u root",
    "ls -la; cd /tmp && echo done",
    "auth_method = oauth2",
    "PASSWORD_MIN_LENGTH=12",
    "token_type=bearer",
    'grep -rn "api_key" src/',
    "secret_key_base = Rails.application.credentials.secret_key_base",
    "const password = getPasswordFromVault();",
    "redis-cli -a $REDIS_PASSWORD ping",
  ]) {
    assert.deepEqual(maskSecretsForDisplay(source), { text: source, masked: 0 }, source);
  }
  // A literal after a spaced `=` is still a value.
  assert.equal(maskSecretsForDisplay(`const token = "${S}";`).text, `const token = "${M}";`);
});

test("round 4: archive, cloud and key tools, Digest responses and base64 of a credential are masked", () => {
  for (const source of [
    `zip -P ${S} a.zip f`,
    `unzip -P ${S} a.zip`,
    `7z a -p${S} a.7z f`,
    `az login -p ${S}`,
    `twine upload -p ${S}`,
    `ssh-keygen -N ${S} -f k`,
    `vault login ${S}`,
    `Authorization: Digest username="u", response="${S}"`,
    `echo -n ${S} | base64`,
  ]) {
    assertHidden(source);
  }
  // `psql -W` only forces a password prompt; the next word is a database name.
  for (const source of ["psql -W mydatabase", "vault login -method=userpass username=me", "echo hello world | base64", "zip -r out.zip dir"]) {
    assert.deepEqual(maskSecretsForDisplay(source), { text: source, masked: 0 }, source);
  }
});

test("round 4: a code expression or type after `name:` is not masked", () => {
  for (const source of [
    "password: z.string().min(12),",
    "secret: string;",
    "apiKey: options.apiKey,",
    "const user = { name, password: hashed };",
  ]) {
    assert.deepEqual(maskSecretsForDisplay(source), { text: source, masked: 0 }, source);
  }
  assert.equal(maskSecretsForDisplay(`password: ${S}`).text, `password: ${M}`);
  assert.equal(maskSecretsForDisplay(`X-Api-Key: ${S}`).text, `X-Api-Key: ${M}`);
});

test("large inputs stay linear", () => {
  for (const source of ["curl " + "a".repeat(200_000), "x " + "ab1".repeat(70_000), '"' + "a password=abcdefgh ".repeat(20_000)]) {
    const started = performance.now();
    maskSecretsForDisplay(source);
    assert.ok(performance.now() - started < 2_000, `took too long on ${source.slice(0, 20)}`);
  }
});
