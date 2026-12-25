import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderSettingsFacade, ProviderSettingsView } from "@orvlet/provider";
import {
  createOllamaCloudAccountOperations,
  OllamaCloudAccountError,
  readTrustedOllamaSignInUrl,
} from "../src/model-provider/ollamaCloudAccount-v153-row-625.js";

const PROVIDER_ID = "ollama-local";

function createFacade(options: {
  templateId?: string;
  baseUrl?: string;
  providerId?: string;
} = {}): Pick<ProviderSettingsFacade, "getView"> {
  const view = {
    providers: [
      {
        providerId: options.providerId ?? PROVIDER_ID,
        templateId: options.templateId ?? "ollama",
        effectiveConfig: { api: { baseUrl: options.baseUrl ?? "http://127.0.0.1:11434/v1" } },
      },
    ],
  } as unknown as ProviderSettingsView;
  return { getView: () => view };
}

function service(
  fetchImpl: typeof fetch,
  options: Parameters<typeof createFacade>[0] = {},
) {
  return createOllamaCloudAccountOperations(createFacade(options), async () => {}, fetchImpl);
}

test("Ollama cloud account status calls the configured local API without provider credentials", async () => {
  let request: { url: string; init: RequestInit } | undefined;
  const operations = service(async (url, init) => {
    request = { url: String(url), init: init ?? {} };
    return Response.json({ name: "Ada", plan: "Pro", email: "private@example.test" });
  });

  const status = await operations.getOllamaCloudAccountStatus(PROVIDER_ID);

  assert.deepEqual(status, { state: "signed-in", name: "Ada", plan: "Pro" });
  assert.equal(request?.url, "http://127.0.0.1:11434/api/me");
  assert.equal(request?.init.method, "POST");
  assert.equal(request?.init.redirect, "manual");
  assert.deepEqual(Object.fromEntries(new Headers(request?.init.headers).entries()), {
    accept: "application/json",
  });
  assert.equal(request?.init.body, undefined);
});

test("status identifies a signed-out daemon and sign-in returns only its trusted official URL", async () => {
  const trustedUrl = "https://ollama.com/connect?key=temporary&launch=true";
  const operations = service(async () =>
    Response.json({ error: "unauthorized", signin_url: trustedUrl }, { status: 401 }),
  );

  assert.deepEqual(await operations.getOllamaCloudAccountStatus(PROVIDER_ID), { state: "signed-out" });
  assert.equal(await operations.getOllamaCloudSignInUrl(PROVIDER_ID), trustedUrl);
});

test("status does not treat a 401 without a sign-in URL as signed out", async () => {
  const operations = service(async () => Response.json({ error: "unauthorized" }, { status: 401 }));

  await assert.rejects(operations.getOllamaCloudAccountStatus(PROVIDER_ID), (error: unknown) => {
    assert.ok(error instanceof OllamaCloudAccountError);
    assert.equal(error.code, "sign-in-link-unavailable");
    assert.equal(error.statusCode, 401);
    assert.match(error.message, /ollama signin/u);
    return true;
  });
});

test("status does not treat a 401 with an untrusted sign-in URL as signed out", async () => {
  const operations = service(async () =>
    Response.json({ error: "unauthorized", signin_url: "https://attacker.example/phishing" }, { status: 401 }),
  );

  await assert.rejects(operations.getOllamaCloudAccountStatus(PROVIDER_ID), (error: unknown) => {
    assert.ok(error instanceof OllamaCloudAccountError);
    assert.equal(error.code, "sign-in-link-unavailable");
    assert.equal(error.statusCode, 401);
    return true;
  });
});

test("sign-in rejects a daemon response that points to an untrusted browser origin", async () => {
  for (const signinUrl of [
    "http://ollama.com/connect",
    "https://ollama.com.attacker.example/connect",
    "https://attacker.example/connect",
    "https://user@ollama.com/connect",
    "https://ollama.com/connect#fragment",
  ]) {
    const operations = service(async () => Response.json({ signin_url: signinUrl }, { status: 401 }));
    await assert.rejects(operations.getOllamaCloudSignInUrl(PROVIDER_ID), (error: unknown) => {
      assert.ok(error instanceof OllamaCloudAccountError);
      assert.equal(error.code, "sign-in-link-unavailable");
      return true;
    });
  }
});

test("signout is sent to the same configured Ollama API and treats an already signed-out daemon as complete", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const operations = service(async (url, init) => {
    requests.push({ url: String(url), init: init ?? {} });
    return Response.json({ error: "unauthorized" }, { status: 401 });
  });

  await operations.signOutOllamaCloudAccount(PROVIDER_ID);

  assert.equal(requests[0]?.url, "http://127.0.0.1:11434/api/signout");
  assert.equal(requests[0]?.init.method, "POST");
  assert.equal(new Headers(requests[0]?.init.headers).has("authorization"), false);
});

test("local private Ollama endpoints with a path prefix retain it and remove only the OpenAI version suffix", async () => {
  let requestedUrl = "";
  const operations = service(
    async (url) => {
      requestedUrl = String(url);
      return Response.json({ name: "Ada" });
    },
    { baseUrl: "http://192.168.1.28:11434/ollama/v1/" },
  );

  await operations.getOllamaCloudAccountStatus(PROVIDER_ID);

  assert.equal(requestedUrl, "http://192.168.1.28:11434/ollama/api/me");
});

test("account controls refuse non-Ollama or public endpoints before making a request", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return Response.json({ name: "Ada" });
  };

  for (const options of [
    { templateId: "openai", baseUrl: "http://127.0.0.1:11434/v1" },
    { templateId: "ollama", baseUrl: "https://ollama.com/api" },
    { templateId: "ollama", baseUrl: "http://ollama.local:11434/v1?key=secret" },
  ]) {
    await assert.rejects(
      createOllamaCloudAccountOperations(createFacade(options), async () => {}, fetchImpl)
        .getOllamaCloudAccountStatus(PROVIDER_ID),
      OllamaCloudAccountError,
    );
  }
  assert.equal(calls, 0);
});

test("Ollama entitlement errors retain the provider status and bounded response detail", async () => {
  const operations = service(async () =>
    Response.json({ error: "This model requires a plan with more cloud usage." }, { status: 403 }),
  );

  await assert.rejects(operations.getOllamaCloudAccountStatus(PROVIDER_ID), (error: unknown) => {
    assert.ok(error instanceof OllamaCloudAccountError);
    assert.equal(error.code, "request-failed");
    assert.equal(error.statusCode, 403);
    assert.match(error.message, /HTTP 403.*requires a plan with more cloud usage/u);
    return true;
  });
});

test("oversized account response streams are cancelled before the body is buffered", async () => {
  let cancelled = false;
  const responseBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(64 * 1024 + 1));
    },
    cancel() {
      cancelled = true;
    },
  });
  const operations = service(async () => new Response(responseBody, { status: 200 }));

  await assert.rejects(operations.getOllamaCloudAccountStatus(PROVIDER_ID), (error: unknown) => {
    assert.ok(error instanceof OllamaCloudAccountError);
    assert.equal(error.code, "invalid-response");
    assert.match(error.message, /oversized/u);
    return true;
  });
  assert.equal(cancelled, true);
});

test("oversized Content-Length is rejected and cancelled before the response stream is read", async () => {
  let reads = 0;
  let cancelled = false;
  const responseBody = new ReadableStream<Uint8Array>({
    pull() {
      reads += 1;
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  const operations = service(async () =>
    new Response(responseBody, {
      status: 200,
      headers: { "content-length": String(64 * 1024 + 1) },
    }),
  );

  await assert.rejects(operations.getOllamaCloudAccountStatus(PROVIDER_ID), (error: unknown) => {
    assert.ok(error instanceof OllamaCloudAccountError);
    assert.equal(error.code, "invalid-response");
    assert.match(error.message, /oversized/u);
    return true;
  });
  assert.equal(reads, 0);
  assert.equal(cancelled, true);
});

test("status does not interpret an unverified plan and fails closed on malformed success responses", async () => {
  const operations = service(async () => Response.json({ email: "private@example.test", plan: 42 }));

  await assert.rejects(operations.getOllamaCloudAccountStatus(PROVIDER_ID), (error: unknown) => {
    assert.ok(error instanceof OllamaCloudAccountError);
    assert.equal(error.code, "invalid-response");
    return true;
  });
});

test("sign-in URL validation is exact-origin, HTTPS-only, and leaves returned query state intact", () => {
  assert.equal(readTrustedOllamaSignInUrl("https://ollama.com/connect?state=one"), "https://ollama.com/connect?state=one");
  assert.equal(readTrustedOllamaSignInUrl("https://www.ollama.com/connect"), undefined);
  assert.equal(readTrustedOllamaSignInUrl("https://ollama.com:444/connect"), undefined);
  assert.equal(readTrustedOllamaSignInUrl(`https://ollama.com/${"x".repeat(4_097)}`), undefined);
});
