// Run with: pnpm exec tsx --test tests/aws-sigv4.test.ts
// specs/cloud-provider-credentials.md, "AWS credentials": SigV4 signing against the published AWS
// Signature Version 4 test-suite vectors, the double encoding of model ids, and the AWS event-stream
// framing that Bedrock streams use. Pure functions only; nothing is sent anywhere.
import assert from "node:assert/strict";
import test from "node:test";
import {
  awsUriEncode,
  formatAmzDate,
  signAwsRequest,
} from "../apps/orvlet-cli/packages/adapters/src/model/aws-sigv4.ts";
import {
  AwsEventStreamDecoder,
  AwsEventStreamError,
  crc32,
  encodeAwsEventStreamMessage,
} from "../apps/orvlet-cli/packages/adapters/src/model/aws-eventstream.ts";

// The AWS SigV4 test suite's example credentials and time (not real credentials).
const SUITE_CREDENTIALS = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};
const SUITE_DATE = new Date("2015-08-30T12:36:00Z");

function suite(method: string, url: string, headers: Record<string, string> = {}, body = "", service = "service") {
  return signAwsRequest({
    method,
    url: new URL(url),
    headers,
    body,
    region: "us-east-1",
    service,
    credentials: SUITE_CREDENTIALS,
    date: SUITE_DATE,
    // The suite's canonical paths are given as written (it is not a double-encoding service).
    doubleEncodePath: false,
  });
}

test("get-vanilla matches the AWS test suite", () => {
  const signed = suite("GET", "https://example.amazonaws.com/");
  assert.equal(
    signed.canonicalRequest,
    [
      "GET",
      "/",
      "",
      "host:example.amazonaws.com",
      "x-amz-date:20150830T123600Z",
      "",
      "host;x-amz-date",
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    ].join("\n"),
  );
  assert.equal(signed.signature, "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  assert.equal(
    signed.headers.authorization,
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
  );
  assert.equal(signed.headers["x-amz-date"], "20150830T123600Z");
});

test("post-vanilla and get-vanilla-query-order-key-case match the AWS test suite", () => {
  assert.equal(
    suite("POST", "https://example.amazonaws.com/").signature,
    "5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b",
  );
  assert.equal(
    suite("GET", "https://example.amazonaws.com/?Param2=value2&Param1=value1").signature,
    "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500",
  );
});

test("the IAM ListUsers example of the SigV4 documentation, with a content type", () => {
  const signed = signAwsRequest({
    method: "GET",
    url: new URL("https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08"),
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
    body: "",
    region: "us-east-1",
    service: "iam",
    credentials: SUITE_CREDENTIALS,
    date: SUITE_DATE,
  });
  assert.equal(signed.signature, "5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7");
  assert.match(signed.headers.authorization!, /SignedHeaders=content-type;host;x-amz-date,/u);
});

test("a session token is sent and signed, and a previous signature is replaced", () => {
  const withToken = signAwsRequest({
    method: "POST",
    url: new URL("https://bedrock-runtime.us-east-1.amazonaws.com/model/m/converse"),
    headers: { authorization: "AWS4-HMAC-SHA256 stale", "content-type": "application/json" },
    body: "{}",
    region: "us-east-1",
    service: "bedrock",
    credentials: { ...SUITE_CREDENTIALS, sessionToken: "synthetic-session-token" },
    date: SUITE_DATE,
  });
  assert.equal(withToken.headers["x-amz-security-token"], "synthetic-session-token");
  assert.match(withToken.headers.authorization!, /SignedHeaders=content-type;host;x-amz-date;x-amz-security-token,/u);
  assert.equal(withToken.headers.authorization!.includes("stale"), false);
  const without = signAwsRequest({
    method: "POST",
    url: new URL("https://bedrock-runtime.us-east-1.amazonaws.com/model/m/converse"),
    headers: { "content-type": "application/json" },
    body: "{}",
    region: "us-east-1",
    service: "bedrock",
    credentials: SUITE_CREDENTIALS,
    date: SUITE_DATE,
  });
  assert.notEqual(withToken.signature, without.signature);
  // The secret never appears in what is sent.
  for (const value of Object.values(withToken.headers)) {
    assert.equal(value.includes(SUITE_CREDENTIALS.secretAccessKey), false);
  }
});

test("model ids with ':' and inference profile ARNs are signed with each segment encoded twice", () => {
  const modelId = "anthropic.claude-v2:1";
  const arn = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.example-model";
  const sign = (id: string) =>
    signAwsRequest({
      method: "POST",
      url: new URL(`https://bedrock-runtime.us-east-1.amazonaws.com/model/${encodeURIComponent(id)}/invoke`),
      headers: {},
      body: "{}",
      region: "us-east-1",
      service: "bedrock",
      credentials: SUITE_CREDENTIALS,
      date: SUITE_DATE,
    });
  assert.equal(sign(modelId).canonicalRequest.split("\n")[1], "/model/anthropic.claude-v2%253A1/invoke");
  assert.equal(
    sign(arn).canonicalRequest.split("\n")[1],
    "/model/arn%253Aaws%253Abedrock%253Aus-east-1%253A123456789012%253Ainference-profile%252Fus.example-model/invoke",
  );
  assert.equal(awsUriEncode("a b*!'()~"), "a%20b%2A%21%27%28%29~");
  assert.equal(formatAmzDate(SUITE_DATE), "20150830T123600Z");
});

test("the event-stream decoder reads whole messages from arbitrary chunks and checks both CRCs", () => {
  const first = encodeAwsEventStreamMessage(
    { ":event-type": "contentBlockDelta", ":message-type": "event", ":content-type": "application/json" },
    JSON.stringify({ contentBlockIndex: 0, delta: { text: "Hel" } }),
  );
  const second = encodeAwsEventStreamMessage({ ":event-type": "messageStop", ":message-type": "event" }, "{}");
  const all = new Uint8Array([...first, ...second]);
  const decoder = new AwsEventStreamDecoder();
  const messages = [];
  for (let offset = 0; offset < all.length; offset += 7) messages.push(...decoder.push(all.subarray(offset, offset + 7)));
  assert.equal(messages.length, 2);
  assert.equal(messages[0]!.headers[":event-type"], "contentBlockDelta");
  assert.deepEqual(JSON.parse(new TextDecoder().decode(messages[0]!.payload)), { contentBlockIndex: 0, delta: { text: "Hel" } });
  assert.equal(messages[1]!.headers[":event-type"], "messageStop");
  assert.equal(decoder.hasPartialMessage(), false);

  const corruptPayload = first.slice();
  corruptPayload[corruptPayload.length - 6] ^= 0xff;
  assert.throws(() => new AwsEventStreamDecoder().push(corruptPayload), AwsEventStreamError);
  const corruptPrelude = first.slice();
  corruptPrelude[2] ^= 0x01;
  assert.throws(() => new AwsEventStreamDecoder().push(corruptPrelude), /prelude checksum/u);
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});

test("the decoder reads every header value type", () => {
  const name = (text: string) => [text.length, ...new TextEncoder().encode(text)];
  const headers = new Uint8Array([
    ...name("t"), 0,
    ...name("f"), 1,
    ...name("b"), 2, 0xff,
    ...name("s"), 3, 0x01, 0x02,
    ...name("i"), 4, 0, 0, 0x01, 0x00,
    ...name("l"), 5, 0, 0, 0, 0, 0, 0, 0, 0x05,
    ...name("y"), 6, 0, 2, 0xaa, 0xbb,
    ...name("str"), 7, 0, 2, 0x68, 0x69,
    ...name("ts"), 8, 0, 0, 0, 0, 0, 0, 0x03, 0xe8,
    ...name("u"), 9, ...Array.from({ length: 16 }, () => 7),
  ]);
  const total = 12 + headers.length + 4;
  const message = new Uint8Array(total);
  const view = new DataView(message.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headers.length);
  view.setUint32(8, crc32(message.subarray(0, 8)));
  message.set(headers, 12);
  view.setUint32(total - 4, crc32(message.subarray(0, total - 4)));
  const [decoded] = new AwsEventStreamDecoder().push(message);
  assert.ok(decoded);
  assert.equal(decoded.headers.t, true);
  assert.equal(decoded.headers.f, false);
  assert.equal(decoded.headers.b, -1);
  assert.equal(decoded.headers.s, 0x0102);
  assert.equal(decoded.headers.i, 256);
  assert.equal(decoded.headers.l, 5n);
  assert.deepEqual([...(decoded.headers.y as Uint8Array)], [0xaa, 0xbb]);
  assert.equal(decoded.headers.str, "hi");
  assert.equal((decoded.headers.ts as Date).getTime(), 1_000);
  assert.equal((decoded.headers.u as Uint8Array).length, 16);
  assert.equal(decoded.payload.length, 0);
});
