import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { DEFAULT_KIMI_CODE_CONFIG, loadKimiNativeConfig } from "../src/config.ts";
import { KIMI_CODE_USER_AGENT } from "../src/constants.ts";
import {
  KIMI_PLACEHOLDER_API_KEY,
  KIMI_SESSION_HEADER,
  MAGPIE_SIGN_IN_HEADER,
  createKimiLoader,
  extractKimiRequestContext,
  refreshKimiAccountTokens,
  toSignInExpiredError,
  type MagpieAuthClient,
  type MagpieAuthRecord,
} from "../src/native-fetch.ts";
import { buildModelsUrl, resolveKimiModelConfig } from "../src/models-core.ts";

type FetchCall = { url: string; init?: RequestInit };

const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "kimi-native-fetch-"));
  tempDirs.push(dir);
  return {
    KIMI_CODE_HOME: join(dir, "kimi-code"),
    KIMI_SHARE_DIR: join(dir, "legacy-kimi"),
    ...extra,
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function sseResponse(text = 'data: {"ok":true}\n\n'): Response {
  return new Response(text, {
    status: 200,
    headers: { "content-type": "text/event-stream", "content-length": String(text.length) },
  });
}

function stubGlobalFetch(
  responder: (call: FetchCall) => Response | Promise<Response>,
): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const call = { url, init };
    calls.push(call);
    return responder(call);
  }) as typeof fetch;
  return calls;
}

function makeAccount(overrides: Partial<MagpieAuthRecord> = {}): MagpieAuthRecord {
  return {
    type: "oauth",
    access: "access-1",
    refresh: "refresh-1",
    expires: Date.now() + 3_600_000,
    region: "mainland-cn",
    ...overrides,
  };
}

function makeMockClient(initial: MagpieAuthRecord | undefined) {
  let stored = initial;
  const lockCalls: Array<{ id: string }> = [];
  const savedBodies: Array<Record<string, unknown>> = [];
  return {
    client: {
      auth: {
        async lock<T>(
          opts: { path: { id: string } },
          fn: (value: MagpieAuthRecord | undefined) => Promise<T> | T,
        ): Promise<T> {
          lockCalls.push({ id: opts.path.id });
          return fn(stored ? structuredClone(stored) : undefined);
        },
        async set(opts: { path: { id: string }; body: Record<string, unknown> }) {
          savedBodies.push(opts.body);
          stored = opts.body as MagpieAuthRecord;
          return { data: true };
        },
      },
    },
    lockCalls,
    savedBodies,
    getStored: () => stored,
  };
}

describe("native Kimi loader", () => {
  it("returns empty options when signed out and never exposes the real token in apiKey", async () => {
    const config = loadKimiNativeConfig({}, {});
    assert.deepEqual(await createKimiLoader({ config }, async () => undefined), {});
    assert.deepEqual(await createKimiLoader({ config }, async () => ({ type: "oauth" })), {});

    const account = makeAccount();
    const loader = await createKimiLoader({ config, env: makeEnv() }, async () => account);
    assert.equal(loader.apiKey, KIMI_PLACEHOLDER_API_KEY);
    assert.notEqual(loader.apiKey, account.access);
    assert.equal(loader.baseURL, "https://api.kimi.com/coding/v1");
    const headers = loader.headers as Record<string, string>;
    // device.ts sends the official CLI UA from constants.ts (kimi-code-cli/2.8.1).
    assert.equal(headers["User-Agent"], KIMI_CODE_USER_AGENT);
    assert.equal(typeof loader.fetch, "function");
  });

  it("gives the anthropic SDK a /v1 base so its /messages suffix lands on /coding/v1/messages", async () => {
    // Contract verified against the host's actual @ai-sdk/anthropic package:
    // createAnthropic defaults baseURL to `https://api.anthropic.com/v1` and
    // buildRequestUrl appends "/messages", so the loader baseURL must be the
    // `/v1` base for every protocol.
    const config = loadKimiNativeConfig({ protocol: "anthropic" }, {});
    const mainland = await createKimiLoader({ config, env: makeEnv() }, async () =>
      makeAccount({ region: "mainland-cn" }),
    );
    assert.equal(mainland.baseURL, "https://api.kimi.com/coding/v1");
    assert.equal(
      `${mainland.baseURL as string}/messages`,
      "https://api.kimi.com/coding/v1/messages",
    );

    const global = await createKimiLoader({ config, env: makeEnv() }, async () =>
      makeAccount({ region: "global" }),
    );
    assert.equal(global.baseURL, "https://api.kimi.ai/coding/v1");
    assert.equal(`${global.baseURL as string}/messages`, "https://api.kimi.ai/coding/v1/messages");
    // Model and file URL derivations stay on the same idempotent /v1 base.
    assert.equal(buildModelsUrl(global.baseURL as string), "https://api.kimi.ai/coding/v1/models");
    assert.equal(`${global.baseURL as string}/files`, "https://api.kimi.ai/coding/v1/files");
  });

  it("injects Bearer auth, strips internal headers, and applies Responses payload optimizations", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return sseResponse();
    }) as typeof fetch;
    const config = loadKimiNativeConfig(
      { protocol: "responses", customHeaders: { "X-Team": "alpha" } },
      {},
    );
    const account = makeAccount();
    const loader = await createKimiLoader(
      { config, env: makeEnv(), fetch: fetchImpl },
      async () => account,
    );
    const nativeFetch = loader.fetch as typeof fetch;

    const response = await nativeFetch("https://api.kimi.com/coding/v1/responses", {
      method: "POST",
      // Magpie's fetchAs applies loader.headers at host-bfbd4c02bbd9.js:4671
      // and then merges incoming params.headers at :4672, overwriting matching
      // names such as User-Agent. nativeFetch must re-apply loader headers.
      headers: {
        ...(loader.headers as Record<string, string>),
        "content-type": "application/json",
        "x-api-key": KIMI_PLACEHOLDER_API_KEY,
        "x-magpie-session-hint": "internal",
        [KIMI_SESSION_HEADER]: "session-42",
      },
      body: JSON.stringify({
        model: "kimi-for-coding",
        stream: true,
        input: [{ role: "user", content: "hi" }],
        max_output_tokens: 262_144,
        reasoning: { effort: "low" },
      }),
    });

    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    const sentHeaders = new Headers(calls[0]?.init?.headers);
    assert.equal(sentHeaders.get("authorization"), "Bearer access-1");
    assert.equal(sentHeaders.get("x-api-key"), null);
    assert.equal(sentHeaders.get("x-magpie-session-hint"), null);
    assert.equal(sentHeaders.get(KIMI_SESSION_HEADER), null);
    assert.equal(sentHeaders.get("x-team"), "alpha");
    assert.equal(sentHeaders.get("user-agent"), KIMI_CODE_USER_AGENT);

    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, any>;
    assert.equal(body.model, "kimi-for-coding");
    // payload.ts applyResponsesThinking writes top-level reasoning (+ summary),
    // deletes thinking/extra_body, and preserves stream when the SDK sets it.
    assert.deepEqual(body.reasoning, { effort: "low", summary: "auto" });
    assert.equal(body.thinking, undefined);
    assert.equal(body.extra_body, undefined);
    assert.equal(body.max_output_tokens, undefined);
    assert.equal(body.prompt_cache_key, "session-42");
    assert.equal(body.stream, true);
  });

  it("restores Kimi identity and custom headers when caller headers overwrite loader.headers", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return sseResponse();
    }) as typeof fetch;
    const config = loadKimiNativeConfig(
      { protocol: "responses", customHeaders: { "X-Team": "alpha" } },
      {},
    );
    const loader = await createKimiLoader({ config, env: makeEnv(), fetch: fetchImpl }, async () =>
      makeAccount(),
    );
    const loaderHeaders = loader.headers as Record<string, string>;

    await (loader.fetch as typeof fetch)("https://api.kimi.com/coding/v1/responses", {
      method: "POST",
      headers: {
        "user-agent": "magpie/0.1.6801",
        "x-msh-platform": "other-client",
        "x-msh-version": "0.0.0",
        "x-team": "caller",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "kimi-for-coding", input: "hi" }),
    });

    assert.equal(calls.length, 1);
    const sentHeaders = new Headers(calls[0]?.init?.headers);
    assert.equal(sentHeaders.get("user-agent"), KIMI_CODE_USER_AGENT);
    assert.equal(sentHeaders.get("x-msh-platform"), loaderHeaders["X-Msh-Platform"]);
    assert.equal(sentHeaders.get("x-msh-version"), loaderHeaders["X-Msh-Version"]);
    assert.equal(sentHeaders.get("x-msh-device-id"), loaderHeaders["X-Msh-Device-Id"]);
    assert.equal(sentHeaders.get("x-team"), "alpha");
    assert.equal(sentHeaders.get("authorization"), "Bearer access-1");
  });

  it("keeps explicit output caps, clamps to generation cap, and omits window-seeded caps", async () => {
    const calls: FetchCall[] = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: "", init });
      return sseResponse();
    }) as typeof fetch;
    const config = loadKimiNativeConfig(
      { protocol: "openai", generation: { maxCompletionTokens: 32_000 } },
      {},
    );
    const loader = await createKimiLoader({ config, env: makeEnv(), fetch: fetchImpl }, async () =>
      makeAccount(),
    );
    const nativeFetch = loader.fetch as typeof fetch;

    // payload.ts never clamps to contextWindow; only generation.maxCompletionTokens
    // is a hard cap (payload.test.ts:701-730), while explicit per-request caps are kept.
    await nativeFetch("https://api.kimi.com/coding/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "kimi-for-coding",
        messages: [],
        max_completion_tokens: 500_000,
      }),
    });
    await nativeFetch("https://api.kimi.com/coding/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "kimi-for-coding", messages: [], max_completion_tokens: 4096 }),
    });
    await nativeFetch("https://api.kimi.com/coding/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "kimi-for-coding",
        messages: [],
        max_completion_tokens: 262_144,
      }),
    });

    const uncappedCalls: FetchCall[] = [];
    const uncappedFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      uncappedCalls.push({ url: "", init });
      return sseResponse();
    }) as typeof fetch;
    const uncappedLoader = await createKimiLoader(
      {
        config: loadKimiNativeConfig({ protocol: "openai" }, {}),
        env: makeEnv(),
        fetch: uncappedFetch,
      },
      async () => makeAccount(),
    );
    await (uncappedLoader.fetch as typeof fetch)(
      "https://api.kimi.com/coding/v1/chat/completions",
      {
        method: "POST",
        body: JSON.stringify({
          model: "kimi-for-coding",
          messages: [],
          max_completion_tokens: 500_000,
        }),
      },
    );

    const bodies = calls.map((call) => JSON.parse(String(call.init?.body)));
    assert.equal(bodies[0].max_completion_tokens, 32_000);
    assert.equal(bodies[1].max_completion_tokens, 4096);
    assert.equal(bodies[2].max_completion_tokens, 32_000);
    const uncappedBody = JSON.parse(String(uncappedCalls[0]?.init?.body));
    assert.equal(uncappedBody.max_completion_tokens, 500_000);
  });

  it("buffers a consumed Request stream body and retries once after a 401 refresh", async () => {
    const env = makeEnv();
    const tokenCalls = stubGlobalFetch((call) => {
      if (call.url === "https://api.kimi.com/coding/v1/models") {
        return jsonResponse({ data: [] });
      }
      assert.equal(call.url, "https://auth.kimi.com/api/oauth/token");
      assert.match(String(call.init?.body), /grant_type=refresh_token/);
      return jsonResponse({
        access_token: "access-2",
        refresh_token: "refresh-2",
        expires_in: 900,
      });
    });

    const modelCalls: Array<{ authorization: string | null; body: string }> = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      modelCalls.push({
        authorization: headers.get("authorization"),
        body: String(init?.body),
      });
      if (modelCalls.length === 1) {
        return jsonResponse({ error: "invalid_authentication_error" }, 401);
      }
      return sseResponse('data: {"recovered":true}\n\n');
    }) as typeof fetch;

    const mock = makeMockClient(makeAccount());
    const config = loadKimiNativeConfig({ protocol: "responses" }, {});
    const account = makeAccount();
    const loader = await createKimiLoader(
      { client: mock.client, config, env, fetch: fetchImpl },
      async () => account,
    );
    const nativeFetch = loader.fetch as typeof fetch;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({ model: "kimi-for-coding", input: "hello", max_output_tokens: 100 }),
          ),
        );
        controller.close();
      },
    });
    const request = new Request("https://api.kimi.com/coding/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);

    const response = await nativeFetch(request);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get(MAGPIE_SIGN_IN_HEADER), "renewed");
    assert.equal(await response.text(), 'data: {"recovered":true}\n\n');

    assert.equal(modelCalls.length, 2);
    assert.equal(modelCalls[0]?.authorization, "Bearer access-1");
    assert.equal(modelCalls[1]?.authorization, "Bearer access-2");
    assert.equal(modelCalls[0]?.body, modelCalls[1]?.body);
    const sent = JSON.parse(modelCalls[1]?.body ?? "{}");
    assert.equal(sent.max_output_tokens, 100);
    assert.equal(sent.prompt_cache_key, undefined);
    assert.equal(
      tokenCalls.filter((call) => call.url === "https://auth.kimi.com/api/oauth/token").length,
      1,
    );
    assert.deepEqual(mock.lockCalls, [{ id: "kimi-coding" }]);
    assert.equal(mock.savedBodies.length, 1);
    assert.equal(mock.savedBodies[0]?.access, "access-2");
    assert.equal(mock.savedBodies[0]?.refresh, "refresh-2");
  });

  it("keeps cached model extras when a 401 refresh succeeds but model discovery returns none", async () => {
    const env = makeEnv();
    // Token endpoint succeeds; /models answers with an empty catalog, so the
    // refreshed extras carry no metadata and must not wipe the cached ones.
    stubGlobalFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse({ data: [] })
        : jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 900 }),
    );
    const bodies: Array<Record<string, any>> = [];
    let modelRequests = 0;
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      modelRequests++;
      if (modelRequests === 1) return jsonResponse({ error: "invalid_authentication_error" }, 401);
      bodies.push(JSON.parse(String(init?.body)));
      return sseResponse();
    }) as typeof fetch;

    const cachedExtras = {
      wireModelId: "kimi-for-coding",
      contextLength: 262_144,
      supportsThinkingType: "only" as const,
      supportEfforts: ["low", "max"],
      defaultEffort: "max",
    };
    const mock = makeMockClient(makeAccount({ extras: structuredClone(cachedExtras) }));
    const config = loadKimiNativeConfig({}, {});
    const loader = await createKimiLoader(
      { client: mock.client, config, env, fetch: fetchImpl },
      async () => makeAccount({ extras: structuredClone(cachedExtras) }),
    );
    const nativeFetch = loader.fetch as typeof fetch;

    const first = await nativeFetch("https://api.kimi.com/coding/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "kimi-for-coding", input: "hi" }),
    });
    assert.equal(first.status, 200);
    // The persisted record keeps the cached extras too (save only replaces
    // extras when the refreshed set carries discovery metadata).
    assert.deepEqual(mock.getStored()?.extras, cachedExtras);

    await nativeFetch("https://api.kimi.com/coding/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "kimi-for-coding", input: "again" }),
    });
    // Cached extras still drive payload shaping: supportsThinkingType "only"
    // plus defaultEffort "max" lands on the wire. A wiped catalog would omit
    // reasoning entirely.
    assert.deepEqual(bodies.at(-1)?.reasoning, { effort: "max", summary: "auto" });
  });

  it("replaces cached model extras when the 401 refresh rediscovers a catalog", async () => {
    const env = makeEnv();
    stubGlobalFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse({
            data: [
              {
                id: "kimi-for-coding",
                limit: { context: 131_072 },
                reasoning: { type: "only", effort: { valid: ["low"], default: "low" } },
              },
            ],
          })
        : jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 900 }),
    );
    const bodies: Array<Record<string, any>> = [];
    let modelRequests = 0;
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      modelRequests++;
      if (modelRequests === 1) return jsonResponse({ error: "invalid_authentication_error" }, 401);
      bodies.push(JSON.parse(String(init?.body)));
      return sseResponse();
    }) as typeof fetch;

    const cachedExtras = {
      wireModelId: "kimi-for-coding",
      contextLength: 262_144,
      supportsThinkingType: "only" as const,
      supportEfforts: ["low", "max"],
      defaultEffort: "max",
    };
    const mock = makeMockClient(makeAccount({ extras: structuredClone(cachedExtras) }));
    const config = loadKimiNativeConfig({}, {});
    const loader = await createKimiLoader(
      { client: mock.client, config, env, fetch: fetchImpl },
      async () => makeAccount({ extras: structuredClone(cachedExtras) }),
    );
    const nativeFetch = loader.fetch as typeof fetch;

    const first = await nativeFetch("https://api.kimi.com/coding/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "kimi-for-coding", input: "hi" }),
    });
    assert.equal(first.status, 200);

    const persisted = mock.getStored()?.extras as Record<string, any>;
    assert.equal(persisted.defaultEffort, "low");
    assert.equal(persisted.contextLength, 131_072);
    assert.ok(persisted.modelCatalog?.["kimi-for-coding"]);

    await nativeFetch("https://api.kimi.com/coding/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "kimi-for-coding", input: "again" }),
    });
    // The rediscovered catalog (defaultEffort "low") drives the next payload.
    assert.deepEqual(bodies.at(-1)?.reasoning, { effort: "low", summary: "auto" });
  });

  it("marks sign-in expired without retrying when the 401 refresh is rejected", async () => {
    const env = makeEnv();
    stubGlobalFetch(() =>
      jsonResponse({ error: "invalid_grant", error_description: "revoked" }, 401),
    );
    let modelRequests = 0;
    const fetchImpl = (async () => {
      modelRequests++;
      return jsonResponse({ error: "invalid_authentication_error", message: "bad token" }, 401);
    }) as typeof fetch;

    const config = loadKimiNativeConfig({}, {});
    const loader = await createKimiLoader({ config, env, fetch: fetchImpl }, async () =>
      makeAccount(),
    );
    const response = await (loader.fetch as typeof fetch)(
      "https://api.kimi.com/coding/v1/responses",
      { method: "POST", body: JSON.stringify({ model: "kimi-for-coding", input: "hi" }) },
    );

    assert.equal(modelRequests, 1);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get(MAGPIE_SIGN_IN_HEADER), "expired");
    assert.match(await response.text(), /bad token/);
  });

  it("does not loop when a refreshed token is still rejected with 401", async () => {
    const env = makeEnv();
    stubGlobalFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse({ data: [] })
        : jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 900 }),
    );
    let modelRequests = 0;
    const fetchImpl = (async () => {
      modelRequests++;
      return jsonResponse({ error: "invalid_authentication_error" }, 401);
    }) as typeof fetch;

    const config = loadKimiNativeConfig({}, {});
    const loader = await createKimiLoader({ config, env, fetch: fetchImpl }, async () =>
      makeAccount(),
    );
    const response = await (loader.fetch as typeof fetch)(
      "https://api.kimi.com/coding/v1/responses",
      { method: "POST", body: JSON.stringify({ model: "kimi-for-coding", input: "hi" }) },
    );

    assert.equal(modelRequests, 2);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get(MAGPIE_SIGN_IN_HEADER), "expired");
  });

  it("leaves a 401 untouched when token refresh fails with a non-login error", async () => {
    const env = makeEnv();
    // A non-retryable 400 fails fast without the 1s/2s retryable-status backoff.
    stubGlobalFetch(() => jsonResponse({ error: "temporarily_unavailable" }, 400));
    const warnings: string[] = [];
    let modelRequests = 0;
    const fetchImpl = (async () => {
      modelRequests++;
      return jsonResponse({ error: "invalid_authentication_error" }, 401);
    }) as typeof fetch;

    const config = loadKimiNativeConfig({}, {});
    const loader = await createKimiLoader(
      {
        config,
        env,
        fetch: fetchImpl,
        log: (level, message) => {
          if (level === "warn") warnings.push(message);
        },
      },
      async () => makeAccount(),
    );
    const response = await (loader.fetch as typeof fetch)(
      "https://api.kimi.com/coding/v1/responses",
      { method: "POST", body: JSON.stringify({ model: "kimi-for-coding", input: "hi" }) },
    );

    assert.equal(modelRequests, 1);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get(MAGPIE_SIGN_IN_HEADER), null);
    assert.match(await response.text(), /invalid_authentication_error/);
    assert.equal(warnings.length, 1);
  });

  it("does not refresh on membership 403s and preserves Kimi quota error shaping", async () => {
    const env = makeEnv();
    const globalCalls = stubGlobalFetch(() => {
      throw new Error("token endpoint must not be called for 403");
    });
    let modelRequests = 0;
    const fetchImpl = (async () => {
      modelRequests++;
      if (modelRequests === 1) {
        return jsonResponse(
          { error: { message: "current subscription does not have access to k3" } },
          403,
        );
      }
      if (modelRequests === 2) {
        // wrapKimiResponse preserves HTTP status; hard-quota rewriting keys on
        // 429 + exceeded_current_quota_error (errors.ts / quota-error.test.ts).
        return jsonResponse(
          { error: { type: "exceeded_current_quota_error", message: "usage limit reached" } },
          429,
          { "retry-after": "30", "content-encoding": "gzip", "content-length": "999" },
        );
      }
      return jsonResponse({ error: { type: "rate_limit_error", message: "slow down" } }, 429, {
        "retry-after": "5",
      });
    }) as typeof fetch;

    const config = loadKimiNativeConfig({}, {});
    const loader = await createKimiLoader({ config, env, fetch: fetchImpl }, async () =>
      makeAccount(),
    );
    const nativeFetch = loader.fetch as typeof fetch;

    const membership = await nativeFetch("https://api.kimi.com/coding/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "k3", input: "hi" }),
    });
    assert.equal(membership.status, 403);
    assert.match(await membership.text(), /does not have access to k3/);

    const quota = await nativeFetch("https://api.kimi.com/coding/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "k3", input: "hi" }),
    });
    assert.equal(quota.status, 429);
    assert.equal(quota.headers.get("retry-after"), "30");
    assert.equal(quota.headers.get("content-length"), null);
    assert.equal(quota.headers.get("content-encoding"), null);
    assert.match(await quota.text(), /hard quota limit/);

    const transient = await nativeFetch("https://api.kimi.com/coding/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "k3", input: "hi" }),
    });
    assert.equal(transient.status, 429);
    assert.match(await transient.text(), /slow down/);
    assert.equal(globalCalls.length, 0);
  });

  it("does not refresh and marks sign-in kept on non-auth 401s across oauth and api-key accounts", async () => {
    const env = makeEnv();
    const globalCalls = stubGlobalFetch(() => {
      throw new Error("token endpoint must not be called for non-auth 401");
    });
    let callCount = 0;
    const fetchImpl = (async () => {
      callCount++;
      return callCount === 1
        ? jsonResponse({ error: { message: "k3-256k supports only 256K context" } }, 401)
        : jsonResponse(
            { error: { message: "Current plan supports only kimi-k3 up to 256K context" } },
            401,
          );
    }) as typeof fetch;

    const config = loadKimiNativeConfig({}, {});
    const oauthLoader = await createKimiLoader({ config, env, fetch: fetchImpl }, async () =>
      makeAccount(),
    );
    const overflow = await (oauthLoader.fetch as typeof fetch)(
      "https://api.kimi.com/coding/v1/responses",
      {
        method: "POST",
        body: JSON.stringify({ model: "k3-256k", input: "hi" }),
      },
    );
    assert.equal(overflow.status, 401);
    assert.equal(overflow.headers.get(MAGPIE_SIGN_IN_HEADER), "kept");
    assert.match(await overflow.text(), /not an authentication failure/);

    const apiLoader = await createKimiLoader({ config, env, fetch: fetchImpl }, async () => ({
      type: "api",
      key: "sk-kimi-test",
    }));
    const membership = await (apiLoader.fetch as typeof fetch)(
      "https://api.kimi.com/coding/v1/responses",
      {
        method: "POST",
        body: JSON.stringify({ model: "k3", input: "hi" }),
      },
    );
    assert.equal(membership.status, 401);
    assert.equal(membership.headers.get(MAGPIE_SIGN_IN_HEADER), "kept");
    assert.match(await membership.text(), /Current plan supports only/);
    assert.equal(globalCalls.length, 0);
  });

  it("marks sign-in kept instead of expired when a retry after refresh returns a non-auth 401", async () => {
    const env = makeEnv();
    stubGlobalFetch(() =>
      jsonResponse({
        access_token: "fresh-access",
        refresh_token: "fresh-refresh",
        expires_in: 900,
      }),
    );
    let modelRequests = 0;
    const fetchImpl = (async () => {
      modelRequests++;
      if (modelRequests === 1) {
        return jsonResponse({ error: { type: "invalid_authentication_error" } }, 401);
      }
      return jsonResponse({ error: { message: "k3-256k supports only 256K context" } }, 401);
    }) as typeof fetch;

    const config = loadKimiNativeConfig({}, {});
    const loader = await createKimiLoader({ config, env, fetch: fetchImpl }, async () =>
      makeAccount(),
    );
    const response = await (loader.fetch as typeof fetch)(
      "https://api.kimi.com/coding/v1/responses",
      {
        method: "POST",
        body: JSON.stringify({ model: "k3-256k", input: "hi" }),
      },
    );

    assert.equal(modelRequests, 2);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get(MAGPIE_SIGN_IN_HEADER), "kept");
    assert.match(await response.text(), /not an authentication failure/);
  });

  it("uploads large inline media to the account-region /files endpoint and rewrites to ms://", async () => {
    const env = makeEnv();
    const uploads: Array<{
      url: string;
      authorization: string | null;
      contentType: string | null;
      wireBody: string;
    }> = [];
    const chatBodies: any[] = [];
    const pngBase64 = Buffer.alloc(256, 7).toString("base64");
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/files")) {
        assert.ok(init?.body instanceof FormData);
        // Real fetch/undici injects the multipart boundary header when handed a
        // FormData body; Request reproduces that exact header + wire encoding.
        const wire = new Request(url, {
          method: init.method ?? "POST",
          headers: init.headers,
          body: init.body,
        });
        uploads.push({
          url,
          authorization: wire.headers.get("authorization"),
          contentType: wire.headers.get("content-type"),
          wireBody: await wire.text(),
        });
        return jsonResponse({ id: "file-abc123" });
      }
      chatBodies.push(JSON.parse(String(init?.body)));
      return sseResponse();
    }) as typeof fetch;

    const config = loadKimiNativeConfig({ protocol: "openai", uploadThresholdBytes: 64 }, {});
    const loader = await createKimiLoader({ config, env, fetch: fetchImpl }, async () =>
      makeAccount({ region: "global" }),
    );
    await (loader.fetch as typeof fetch)("https://api.kimi.ai/coding/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "kimi-for-coding",
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${pngBase64}` } },
            ],
          },
        ],
      }),
    });

    assert.equal(uploads.length, 1);
    assert.equal(uploads[0]?.url, "https://api.kimi.ai/coding/v1/files");
    assert.equal(uploads[0]?.authorization, "Bearer access-1");
    assert.match(uploads[0]?.contentType ?? "", /^multipart\/form-data; boundary=/);
    const boundary = uploads[0]?.contentType?.split("boundary=")[1] ?? "";
    assert.ok(boundary.length > 0);
    assert.ok(uploads[0]?.wireBody.includes(`--${boundary}`));
    assert.match(uploads[0]?.wireBody ?? "", /name="purpose"/);
    assert.match(uploads[0]?.wireBody ?? "", /name="file"/);
    const content = chatBodies[0]?.messages?.[0]?.content?.[0];
    assert.deepEqual(content, { type: "image_url", image_url: { url: "ms://file-abc123" } });
  });

  it("uploads large inline Responses input_image to /files, caches across requests, and keeps small images inline", async () => {
    const env = makeEnv();
    const uploads: Array<{ url: string; wireBody: string }> = [];
    const responseBodies: Array<Record<string, any>> = [];
    const pngBase64 = Buffer.alloc(256, 99).toString("base64");
    const smallPngBase64 = Buffer.alloc(16, 3).toString("base64");
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/files")) {
        assert.ok(init?.body instanceof FormData);
        const wire = new Request(url, {
          method: init.method ?? "POST",
          headers: init.headers,
          body: init.body,
        });
        uploads.push({ url, wireBody: await wire.text() });
        return jsonResponse({ id: "resp-file-1" });
      }
      responseBodies.push(JSON.parse(String(init?.body)));
      return sseResponse();
    }) as typeof fetch;

    const config = loadKimiNativeConfig({ protocol: "responses", uploadThresholdBytes: 64 }, {});
    const loader = await createKimiLoader({ config, env, fetch: fetchImpl }, async () =>
      makeAccount(),
    );
    const nativeFetch = loader.fetch as typeof fetch;
    const makeBody = () =>
      JSON.stringify({
        model: "kimi-for-coding",
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: "compare these" },
              {
                type: "input_image",
                detail: "auto",
                image_url: `data:image/png;base64,${pngBase64}`,
              },
            ],
          },
          {
            type: "function_call_output",
            call_id: "fc_1",
            output: [{ type: "input_image", image_url: `data:image/png;base64,${pngBase64}` }],
          },
          {
            role: "user",
            content: [
              { type: "input_image", image_url: `data:image/png;base64,${smallPngBase64}` },
            ],
          },
        ],
      });

    await nativeFetch("https://api.kimi.com/coding/v1/responses", {
      method: "POST",
      body: makeBody(),
    });
    await nativeFetch("https://api.kimi.com/coding/v1/responses", {
      method: "POST",
      body: makeBody(),
    });

    // One /files upload total: the large image is deduped within the request
    // (message content + tool output) and reused from the account-scoped cache
    // on the second request; the 16-byte image stays below the 64-byte threshold.
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0]?.url, "https://api.kimi.com/coding/v1/files");
    assert.match(uploads[0]?.wireBody ?? "", /name="purpose"[\r\n]+image/);
    assert.match(uploads[0]?.wireBody ?? "", /filename="upload\.png"/);

    assert.equal(responseBodies.length, 2);
    for (const body of responseBodies) {
      assert.deepEqual(body.input[0].content[1], {
        type: "input_image",
        detail: "auto",
        image_url: "ms://resp-file-1",
      });
      assert.deepEqual(body.input[1].output[0], {
        type: "input_image",
        image_url: "ms://resp-file-1",
      });
      assert.deepEqual(body.input[2].content[0], {
        type: "input_image",
        image_url: `data:image/png;base64,${smallPngBase64}`,
      });
    }
  });

  it("propagates configured customHeaders to /files uploads while keeping the Bearer token", async () => {
    const env = makeEnv();
    const uploads: Array<{ team: string | null; authorization: string | null }> = [];
    const pngBase64 = Buffer.alloc(128, 5).toString("base64");
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/files")) {
        const headers = new Headers(init?.headers);
        uploads.push({
          team: headers.get("x-team"),
          authorization: headers.get("authorization"),
        });
        return jsonResponse({ id: "file-headers" });
      }
      return sseResponse();
    }) as typeof fetch;

    const config = loadKimiNativeConfig(
      { protocol: "openai", customHeaders: { "X-Team": "alpha" }, uploadThresholdBytes: 64 },
      {},
    );
    const loader = await createKimiLoader({ config, env, fetch: fetchImpl }, async () =>
      makeAccount(),
    );
    await (loader.fetch as typeof fetch)("https://api.kimi.com/coding/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "kimi-for-coding",
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:image/png;base64,${pngBase64}` } },
            ],
          },
        ],
      }),
    });

    // Chat requests already carry customHeaders via loader.headers (asserted
    // in the Responses payload test above); the upload path must match.
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0]?.team, "alpha");
    assert.equal(uploads[0]?.authorization, "Bearer access-1");
  });
});

describe("native Kimi account token refresh", () => {
  it("returns null for API-key accounts", async () => {
    const config = loadKimiNativeConfig({}, {});
    const result = await refreshKimiAccountTokens(
      { config, env: makeEnv() },
      { type: "api", key: "sk-kimi-test" },
    );
    assert.equal(result, null);
  });

  it("adopts a peer's newer saved token under the client lock without spending the old token", async () => {
    const globalCalls = stubGlobalFetch(() => {
      throw new Error("should not call the token endpoint when a peer already rotated");
    });
    const peer = makeAccount({
      access: "peer-access",
      refresh: "peer-refresh",
      expires: Date.now() + 900_000,
    });
    const mock = makeMockClient(peer);
    const config = loadKimiNativeConfig({}, {});
    const result = await refreshKimiAccountTokens(
      { client: mock.client, config, env: makeEnv() },
      makeAccount(),
    );
    assert.equal(result?.access, "peer-access");
    assert.equal(result?.refresh, "peer-refresh");
    assert.equal(globalCalls.length, 0);
  });

  it("falls back to refreshing when an older Magpie client lock stub never runs the callback", async () => {
    const env = makeEnv();
    stubGlobalFetch((call) =>
      call.url.endsWith("/models")
        ? jsonResponse({ data: [] })
        : jsonResponse({
            access_token: "fresh-access",
            refresh_token: "fresh-refresh",
            expires_in: 600,
          }),
    );
    const config = loadKimiNativeConfig({}, {});
    // Simulates an older Magpie host whose untyped lock stub never runs fn.
    const legacyLock = (async () => ({ data: undefined })) as unknown as NonNullable<
      NonNullable<MagpieAuthClient["auth"]>["lock"]
    >;
    const result = await refreshKimiAccountTokens(
      {
        client: { auth: { lock: legacyLock } },
        config,
        env,
      },
      makeAccount(),
    );
    assert.equal(result?.access, "fresh-access");
    assert.equal(result?.refresh, "fresh-refresh");
  });

  it("classifies permanent refresh rejection as signIn expired", async () => {
    const env = makeEnv();
    stubGlobalFetch(() => jsonResponse({ error: "invalid_grant" }, 400));
    const config = loadKimiNativeConfig({}, {});
    await assert.rejects(
      () => refreshKimiAccountTokens({ config, env }, makeAccount()),
      (error: unknown) =>
        toSignInExpiredError(error).signIn === "expired" &&
        /no longer valid/.test((error as Error).message),
    );
  });

  it("sends configured customHeaders on refresh-time /models discovery", async () => {
    const env = makeEnv();
    const modelCalls: Array<{ team: string | null; authorization: string | null }> = [];
    stubGlobalFetch((call) => {
      if (call.url.endsWith("/models")) {
        const headers = new Headers(call.init?.headers);
        modelCalls.push({
          team: headers.get("x-team"),
          authorization: headers.get("authorization"),
        });
        return jsonResponse({ data: [] });
      }
      return jsonResponse({
        access_token: "access-2",
        refresh_token: "refresh-2",
        expires_in: 900,
      });
    });

    const config = loadKimiNativeConfig({ customHeaders: { "X-Team": "alpha" } }, {});
    const result = await refreshKimiAccountTokens({ config, env }, makeAccount());

    assert.equal(result?.access, "access-2");
    assert.equal(modelCalls.length, 1);
    assert.equal(modelCalls[0]?.team, "alpha");
    // Discovery runs with the freshly rotated access token.
    assert.equal(modelCalls[0]?.authorization, "Bearer access-2");
  });
});

describe("extractKimiRequestContext", () => {
  const baseModel = resolveKimiModelConfig(DEFAULT_KIMI_CODE_CONFIG.model, {});

  it("extracts reasoning variants across protocol payload shapes", () => {
    assert.equal(
      extractKimiRequestContext({ reasoning: { effort: "minimal" } }, "openai-responses", baseModel)
        .reasoning,
      "minimal",
    );
    assert.equal(
      extractKimiRequestContext({ reasoning_effort: "max" }, "openai-completions", baseModel)
        .reasoning,
      "max",
    );
    assert.equal(
      extractKimiRequestContext({ thinking: { type: "disabled" } }, "anthropic-messages", baseModel)
        .reasoning,
      "off",
    );
    assert.equal(
      extractKimiRequestContext(
        { output_config: { effort: "low" } },
        "anthropic-messages",
        baseModel,
      ).reasoning,
      "low",
    );
  });

  it("leaves reasoning unset when no variant is sent so payload.ts applies defaultEffort", () => {
    const onlyLowMax = resolveKimiModelConfig(DEFAULT_KIMI_CODE_CONFIG.model, {
      supportEfforts: ["low", "max"],
      defaultEffort: "max",
    });
    assert.equal(
      extractKimiRequestContext({}, "anthropic-messages", onlyLowMax).reasoning,
      undefined,
    );
  });

  it("distinguishes explicit output caps from SDK-seeded window caps", () => {
    assert.equal(
      extractKimiRequestContext({ max_tokens: 262_144 }, "anthropic-messages", baseModel)
        .requestMaxTokens,
      undefined,
    );
    assert.equal(
      extractKimiRequestContext({ max_tokens: 1024 }, "anthropic-messages", baseModel)
        .requestMaxTokens,
      1024,
    );
  });
});
