import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { KimiCodePlugin, _internal } from "../index.ts";
import { PROVIDER_ID } from "../src/constants.ts";
import type { KimiOAuthExtras } from "../src/models-core.ts";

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
  const dir = mkdtempSync(join(tmpdir(), "kimi-native-ext-"));
  tempDirs.push(dir);
  return {
    KIMI_CODE_HOME: join(dir, "kimi-code"),
    KIMI_SHARE_DIR: join(dir, "legacy-kimi"),
    ...extra,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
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

function makeMockClient(stored?: Record<string, unknown>) {
  const saved: Array<Record<string, unknown>> = [];
  const locks: string[] = [];
  return {
    client: {
      auth: {
        async lock<T>(
          opts: { path: { id: string } },
          fn: (value: Record<string, unknown> | undefined) => Promise<T> | T,
        ): Promise<T> {
          locks.push(opts.path.id);
          return fn(stored ? structuredClone(stored) : undefined);
        },
        async set(opts: { path: { id: string }; body: Record<string, unknown> }) {
          saved.push(opts.body);
          stored = opts.body;
          return { data: true };
        },
      },
      app: {
        async log() {
          return { data: true };
        },
      },
    },
    saved,
    locks,
  };
}

function withEnv<T>(env: NodeJS.ProcessEnv, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    const value = env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return fn().finally(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const CATALOG_RESPONSE = {
  data: [
    {
      id: "kimi-for-coding",
      display_name: "Kimi For Coding",
      context_length: 262_144,
      supports_reasoning: true,
      supports_image_in: true,
    },
    {
      id: "k3",
      display_name: "Kimi K3",
      context_length: 1_048_576,
      reasoning: {
        type: "both",
        effort: { valid: ["low", "max"], default: "max" },
      },
      modalities: { input: ["text", "image"] },
    },
  ],
};

describe("native KimiCodePlugin hooks", () => {
  it("registers config with protocol-selected SDK, endpoints, and static fallback models", async () => {
    const env = makeEnv();
    await withEnv(env, async () => {
      const cases = [
        [undefined, "@ai-sdk/openai", "https://api.kimi.com/coding/v1"],
        [{ protocol: "openai" }, "@ai-sdk/openai-compatible", "https://api.kimi.com/coding/v1"],
        [{ protocol: "anthropic" }, "@ai-sdk/anthropic", "https://api.kimi.com/coding/v1"],
        [
          { protocol: "anthropic", region: "global" },
          "@ai-sdk/anthropic",
          "https://api.kimi.ai/coding/v1",
        ],
      ] as const;

      for (const [options, npm, api] of cases) {
        const hooks = await KimiCodePlugin({}, options);
        const cfg: Record<string, any> = {};
        await hooks.config(cfg);
        const provider = cfg.provider[PROVIDER_ID];
        assert.equal(provider.npm, npm);
        assert.equal(provider.api, api);
        assert.deepEqual(Object.keys(provider.models), [
          "kimi-for-coding",
          "kimi-for-coding-highspeed",
          "k3",
        ]);
        assert.equal(provider.models["k3"].limit.context, 262_144);
        assert.equal(provider.models["k3"].limit.output, 262_144);
        assert.equal(provider.models["k3"].reasoning, true);
        assert.equal(provider.models["k3"].tool_call, true);
      }

      // Magpie may also pass options via input.magpie.options, and an existing
      // user-edited provider entry must be left untouched (??= semantics).
      const hooks = await KimiCodePlugin({ magpie: { options: { protocol: "openai" } } });
      const cfg: Record<string, any> = {
        provider: { [PROVIDER_ID]: { name: "Custom Kimi" } },
      };
      await hooks.config(cfg);
      assert.deepEqual(cfg.provider[PROVIDER_ID], { name: "Custom Kimi" });
    });
  });

  it("reads plugin options through the async magpie.options.get accessor only when explicit options are absent", async () => {
    const env = makeEnv();
    await withEnv(env, async () => {
      // 1. `input.magpie.options` as the host's boolean-switch function must not
      //    be read as an options object; defaults apply without a ConfigError.
      const switchFn = () => {
        throw new Error("boolean-switch function must not be read as an options object");
      };
      const hooksDefault = await KimiCodePlugin({ magpie: { options: switchFn } });
      const cfgDefault: Record<string, any> = {};
      await hooksDefault.config(cfgDefault);
      assert.equal(cfgDefault.provider[PROVIDER_ID].npm, "@ai-sdk/openai");

      // 2. An options object returned by `magpie.options.get()` is honored.
      const hooksGetter = await KimiCodePlugin({
        magpie: { options: { get: async () => ({ protocol: "openai" }) } },
      });
      const cfgGetter: Record<string, any> = {};
      await hooksGetter.config(cfgGetter);
      assert.equal(cfgGetter.provider[PROVIDER_ID].npm, "@ai-sdk/openai-compatible");

      // 3. Explicit second-argument options take precedence over the getter.
      const hooksExplicit = await KimiCodePlugin(
        { magpie: { options: { get: async () => ({ protocol: "openai" }) } } },
        { protocol: "anthropic" },
      );
      const cfgExplicit: Record<string, any> = {};
      await hooksExplicit.config(cfgExplicit);
      assert.equal(cfgExplicit.provider[PROVIDER_ID].npm, "@ai-sdk/anthropic");

      // 4. Managed-option validation still rejects unknown getter options.
      await assert.rejects(
        () =>
          KimiCodePlugin({
            magpie: { options: { get: async () => ({ nope: true }) } },
          }),
        (error: unknown) => /options\.nope/.test((error as Error).message),
      );

      // 5. The getter returning undefined falls back to internal defaults.
      const hooksEmptyGetter = await KimiCodePlugin({
        magpie: { options: { get: async () => undefined } },
      });
      const cfgEmpty: Record<string, any> = {};
      await hooksEmptyGetter.config(cfgEmpty);
      assert.equal(cfgEmpty.provider[PROVIDER_ID].npm, "@ai-sdk/openai");
    });
  });

  it("runs OAuth device flow against the selected region and maps the callback result", async () => {
    const env = makeEnv();
    await withEnv(env, async () => {
      const calls = stubGlobalFetch((call) => {
        if (call.url === "https://auth.kimi.ai/api/oauth/device_authorization") {
          return jsonResponse({
            user_code: "ABCD-1234",
            device_code: "device-1",
            verification_uri: "https://www.kimi.ai/device",
            verification_uri_complete: "https://www.kimi.ai/device?code=ABCD-1234",
            expires_in: 300,
            interval: 1,
          });
        }
        if (call.url === "https://auth.kimi.ai/api/oauth/token") {
          return jsonResponse({
            access_token: "oauth-access",
            refresh_token: "oauth-refresh",
            expires_in: 900,
          });
        }
        if (call.url === "https://api.kimi.ai/coding/v1/models") {
          assert.equal(new Headers(call.init?.headers).get("authorization"), "Bearer oauth-access");
          return jsonResponse(CATALOG_RESPONSE);
        }
        throw new Error(`unexpected request: ${call.url}`);
      });

      const hooks = await KimiCodePlugin({}, { region: "global" });
      const oauth = hooks.auth.methods[0];
      if (oauth?.type !== "oauth") throw new Error("expected OAuth method");
      const authz = await oauth.authorize({ region: "auto" });
      assert.equal(authz.type, undefined);
      assert.equal(authz.method, "auto");
      assert.equal(authz.url, "https://www.kimi.ai/device?code=ABCD-1234");
      assert.match(authz.instructions, /ABCD-1234/);

      const result = await authz.callback!();
      if (result.type !== "success") throw new Error(`login failed: ${result.error}`);
      assert.equal(result.access, "oauth-access");
      assert.equal(result.refresh, "oauth-refresh");
      assert.equal(result.region, "global");
      assert.deepEqual(result.metadata, { region: "global" });
      assert.equal(result.extras?.modelCatalog?.["k3"]?.contextLength, 1_048_576);
      assert.equal(calls.length, 3);
    });
  });

  it("reuses fresh CLI credentials during OAuth authorize without starting device flow", async () => {
    const env = makeEnv();
    await withEnv(env, async () => {
      const credentialPath = join(env.KIMI_CODE_HOME!, "credentials", "kimi-code.json");
      mkdirSync(dirname(credentialPath), { recursive: true });
      writeFileSync(
        credentialPath,
        JSON.stringify({
          access_token: "cli-access",
          refresh_token: "cli-refresh",
          expires_at: Math.floor((Date.now() + 3_600_000) / 1000),
        }),
      );

      const calls = stubGlobalFetch((call) => {
        if (call.url === "https://api.kimi.com/coding/v1/me") {
          return jsonResponse({ user_id: "u-1", nickname: "CLI User" });
        }
        if (call.url === "https://api.kimi.com/coding/v1/models") {
          return jsonResponse(CATALOG_RESPONSE);
        }
        throw new Error(`unexpected request: ${call.url}`);
      });

      const hooks = await KimiCodePlugin({}, {});
      const oauth = hooks.auth.methods[0];
      if (oauth?.type !== "oauth") throw new Error("expected OAuth method");
      const authz = await oauth.authorize({ region: "mainland-cn" });
      assert.equal(authz.url, "");
      assert.equal(authz.method, "auto");
      assert.match(authz.instructions, /Reusing/);

      const result = await authz.callback!();
      if (result.type !== "success") throw new Error(`login failed: ${result.error}`);
      assert.equal(result.access, "cli-access");
      assert.equal(result.refresh, "cli-refresh");
      assert.equal(result.region, "mainland-cn");
      assert.equal(
        calls.some((call) => call.url.includes("device_authorization")),
        false,
      );
    });
  });

  it("sends configured customHeaders on login-time /models discovery while Bearer auth stays intact", async () => {
    const env = makeEnv();
    await withEnv(env, async () => {
      const credentialPath = join(env.KIMI_CODE_HOME!, "credentials", "kimi-code.json");
      mkdirSync(dirname(credentialPath), { recursive: true });
      writeFileSync(
        credentialPath,
        JSON.stringify({
          access_token: "cli-access",
          refresh_token: "cli-refresh",
          expires_at: Math.floor((Date.now() + 3_600_000) / 1000),
        }),
      );

      const modelCalls: Headers[] = [];
      stubGlobalFetch((call) => {
        if (call.url === "https://api.kimi.com/coding/v1/me") {
          return jsonResponse({ user_id: "u-1", nickname: "CLI User" });
        }
        if (call.url === "https://api.kimi.com/coding/v1/models") {
          modelCalls.push(new Headers(call.init?.headers));
          return jsonResponse(CATALOG_RESPONSE);
        }
        throw new Error(`unexpected request: ${call.url}`);
      });

      const hooks = await KimiCodePlugin({}, { customHeaders: { "X-Team": "alpha" } });
      const oauth = hooks.auth.methods[0];
      if (oauth?.type !== "oauth") throw new Error("expected OAuth method");
      const authz = await oauth.authorize({ region: "mainland-cn" });
      assert.equal(authz.method, "auto");

      const result = await authz.callback!();
      if (result.type !== "success") throw new Error(`login failed: ${result.error}`);
      assert.equal(result.extras?.modelCatalog?.["k3"]?.contextLength, 1_048_576);

      assert.equal(modelCalls.length, 1);
      assert.equal(modelCalls[0]?.get("x-team"), "alpha");
      assert.equal(modelCalls[0]?.get("authorization"), "Bearer cli-access");
      assert.equal(modelCalls[0]?.get("accept"), "application/json");
      assert.equal(modelCalls[0]?.get("x-api-key"), null);
    });
  });

  it("returns a failed authorize result for an invalid region prompt answer", async () => {
    const hooks = await KimiCodePlugin({}, {});
    const oauth = hooks.auth.methods[0];
    if (oauth?.type !== "oauth") throw new Error("expected OAuth method");
    const result = await oauth.authorize({ region: "mars" });
    assert.equal(result.type, "failed");
    assert.match(result.error, /Invalid Kimi region/);
  });

  it("refreshes OAuth accounts under the client lock with expired-sign-in classification", async () => {
    const env = makeEnv();
    await withEnv(env, async () => {
      const calls = stubGlobalFetch((call) => {
        if (call.url === "https://auth.kimi.ai/api/oauth/token") {
          return jsonResponse({
            access_token: "refreshed-access",
            refresh_token: "refreshed-refresh",
            expires_in: 900,
          });
        }
        if (call.url === "https://api.kimi.ai/coding/v1/models") {
          return jsonResponse(CATALOG_RESPONSE);
        }
        throw new Error(`unexpected request: ${call.url}`);
      });
      const mock = makeMockClient();
      const hooks = await KimiCodePlugin({ client: mock.client }, {});
      const refreshed = await hooks.auth.refresh!({
        type: "oauth",
        access: "old-access",
        refresh: "old-refresh",
        expires: Date.now() - 1_000,
        region: "global",
      });

      assert.equal(refreshed?.access, "refreshed-access");
      assert.equal(refreshed?.refresh, "refreshed-refresh");
      assert.equal(refreshed?.extras?.modelCatalog?.["k3"]?.contextLength, 1_048_576);
      assert.deepEqual(mock.locks, [PROVIDER_ID]);
      assert.equal(mock.saved.length, 0, "Magpie persists auth.refresh return values itself");
      assert.equal(calls.length, 2);

      // API-key accounts have nothing to refresh.
      assert.equal(await hooks.auth.refresh!({ type: "api", key: "sk-test" }), undefined);

      // The first refresh wrote a fresh token into the shared CLI sidecar; clear
      // it so peer-rotation recovery (oauth-core.ts) doesn't adopt that token
      // instead of exercising the rejected refresh token below.
      rmSync(join(env.KIMI_CODE_HOME!, "credentials", "kimi-code.json"), { force: true });
      stubGlobalFetch(() => jsonResponse({ error: "invalid_grant" }, 401));
      await assert.rejects(
        () =>
          hooks.auth.refresh!({
            type: "oauth",
            access: "dead",
            refresh: "dead-refresh",
            expires: 1,
            region: "global",
          }),
        (error: unknown) => (error as { signIn?: string }).signIn === "expired",
      );
    });
  });

  it("omits extras from auth.refresh when rediscovery fails so cached metadata survives", async () => {
    const env = makeEnv();
    await withEnv(env, async () => {
      // Token refresh succeeds but /models returns an empty catalog: the
      // refreshed extras carry no metadata, so the result must not include an
      // `extras` field at all (Magpie merges returned fields over the stored
      // record; `extras: {}` would wipe the cached catalog).
      stubGlobalFetch((call) =>
        call.url === "https://auth.kimi.com/api/oauth/token"
          ? jsonResponse({
              access_token: "new-access",
              refresh_token: "new-refresh",
              expires_in: 900,
            })
          : jsonResponse({ data: [] }),
      );
      const hooks = await KimiCodePlugin({}, {});
      const refreshed = await hooks.auth.refresh!({
        type: "oauth",
        access: "old-access",
        refresh: "old-refresh",
        expires: Date.now() - 1_000,
        region: "mainland-cn",
        extras: {
          wireModelId: "kimi-for-coding",
          contextLength: 262_144,
          supportsThinkingType: "only",
          supportEfforts: ["low", "max"],
          defaultEffort: "max",
        },
      });

      assert.equal(refreshed?.access, "new-access");
      assert.equal(refreshed?.refresh, "new-refresh");
      assert.equal(refreshed && "extras" in refreshed, false);
    });
  });

  it("discovers provider models per account, persists extras, and recovers a 401 once", async () => {
    const env = makeEnv();
    await withEnv(env, async () => {
      const calls = stubGlobalFetch((call) => {
        if (call.url === "https://auth.kimi.com/api/oauth/token") {
          return jsonResponse({
            access_token: "fresh-access",
            refresh_token: "fresh-refresh",
            expires_in: 900,
          });
        }
        if (call.url === "https://api.kimi.com/coding/v1/models") {
          const bearer = new Headers(call.init?.headers).get("authorization");
          if (bearer === "Bearer stale-access") {
            return jsonResponse({ error: "unauthorized" }, 401);
          }
          assert.equal(bearer, "Bearer fresh-access");
          return jsonResponse(CATALOG_RESPONSE);
        }
        throw new Error(`unexpected request: ${call.url}`);
      });
      const mock = makeMockClient();
      const hooks = await KimiCodePlugin({ client: mock.client }, {});
      const account = {
        type: "oauth",
        access: "stale-access",
        refresh: "stale-refresh",
        expires: Date.now() + 60_000,
        region: "mainland-cn",
      };

      const models = await hooks.provider.models({ models: {} }, { auth: account });
      assert.deepEqual(Object.keys(models), ["kimi-for-coding", "k3"]);
      assert.equal(models["k3"]?.api.url, "https://api.kimi.com/coding/v1");
      assert.equal(models["k3"]?.api.npm, "@ai-sdk/openai");
      assert.equal(models["k3"]?.limit.context, 1_048_576);
      assert.equal(models["k3"]?.limit.output, 1_048_576);
      assert.deepEqual(Object.keys(models["k3"]?.variants ?? {}), [
        "off",
        "minimal",
        "low",
        "xhigh",
        "max",
      ]);
      assert.equal(mock.saved.length, 1);
      assert.equal(mock.saved[0]?.access, "fresh-access");
      assert.equal(mock.saved[0]?.refresh, "fresh-refresh");
      const savedExtras = mock.saved[0]?.extras as KimiOAuthExtras | undefined;
      assert.equal(savedExtras?.modelCatalog?.["k3"]?.contextLength, 1_048_576);
      assert.equal(calls.length, 3);
    });
  });

  it("propagates expired sign-in from provider.models when refresh is rejected", async () => {
    const env = makeEnv();
    await withEnv(env, async () => {
      stubGlobalFetch((call) => {
        if (call.url === "https://api.kimi.com/coding/v1/models") {
          return jsonResponse({ error: "unauthorized" }, 401);
        }
        if (call.url === "https://auth.kimi.com/api/oauth/token") {
          return jsonResponse({ error: "invalid_grant" }, 401);
        }
        throw new Error(`unexpected request: ${call.url}`);
      });
      const hooks = await KimiCodePlugin({}, {});
      await assert.rejects(
        () =>
          hooks.provider.models(
            { models: {} },
            {
              auth: {
                type: "oauth",
                access: "stale",
                refresh: "dead-refresh",
                expires: Date.now() - 1_000,
              },
            },
          ),
        (error: unknown) => (error as { signIn?: string }).signIn === "expired",
      );
    });
  });

  it("keeps cached thinking metadata when catalog discovery fails offline", async () => {
    const env = makeEnv();
    await withEnv(env, async () => {
      stubGlobalFetch(() => jsonResponse({ error: "unavailable" }, 503));
      const hooks = await KimiCodePlugin({}, {});
      const models = await hooks.provider.models(
        { models: {} },
        {
          auth: {
            type: "oauth",
            access: "access",
            refresh: "refresh",
            expires: Date.now() + 60_000,
            extras: {
              modelCatalog: {
                k3: {
                  wireModelId: "k3-wire",
                  contextLength: 1_048_576,
                  supportEfforts: ["low", "max"],
                  defaultEffort: "max",
                },
              },
              modelCatalogVersion: 1,
            },
          },
        },
      );
      assert.equal(models["k3"]?.api.id, "k3-wire");
      assert.equal(models["k3"]?.limit.context, 1_048_576);
      assert.equal((models as Record<symbol, unknown>)[Symbol.for("magpie.fellBack")], true);
    });
  });

  it("wires usage windows, account metadata persistence, and 401 refresh", async () => {
    const env = makeEnv();
    await withEnv(env, async () => {
      const calls = stubGlobalFetch((call) => {
        if (call.url === "https://auth.kimi.ai/api/oauth/token") {
          return jsonResponse({
            access_token: "usage-access-2",
            refresh_token: "usage-refresh-2",
            expires_in: 900,
          });
        }
        const bearer = new Headers(call.init?.headers).get("authorization");
        if (call.url === "https://api.kimi.ai/coding/v1/usages") {
          if (bearer === "Bearer usage-access-1") return jsonResponse({}, 401);
          return jsonResponse({
            usage: { limit: 100, used: 25, remaining: 75, resetTime: "2027-01-01T00:00:00Z" },
            user: { membership: { level: "LEVEL_INTERMEDIATE" } },
            boosterWallet: { balance: { amountLeft: 250 } },
          });
        }
        if (call.url === "https://api.kimi.ai/coding/v1/me") {
          return jsonResponse({
            user_id: "user-42",
            nickname: "Kimi User",
            email: "kimi@example.com",
            user_level_name: "Allegretto",
          });
        }
        throw new Error(`unexpected request: ${call.url}`);
      });
      const mock = makeMockClient();
      const hooks = await KimiCodePlugin({ client: mock.client }, {});
      const usage = await hooks.auth.usage!(async () => ({
        type: "oauth",
        access: "usage-access-1",
        refresh: "usage-refresh-1",
        expires: Date.now() + 60_000,
        region: "global",
      }));

      assert.equal(usage.user, "Kimi User");
      // buildKimiAuthUsage (usage-core.ts) prefers /me's user_level_name for plan.
      assert.equal(usage.plan, "Allegretto");
      assert.equal(usage.windows.length, 1);
      assert.equal(usage.windows[0]?.used, 25);
      assert.equal(usage.account?.userId, "user-42");
      assert.equal(mock.saved.length, 1);
      assert.equal(mock.saved[0]?.access, "usage-access-2");
      assert.equal(mock.saved[0]?.refresh, "usage-refresh-2");
      assert.equal(mock.saved[0]?.accountId, "user-42");
      assert.equal(calls.length, 4);
    });
  });

  it("sets the internal session cache header only for kimi-coding chat requests", async () => {
    const hooks = await KimiCodePlugin({}, {});
    const kimiOutput = { headers: {} as Record<string, string | undefined> };
    await hooks["chat.headers"](
      { model: { providerID: PROVIDER_ID }, sessionID: "sess-1" },
      kimiOutput,
    );
    assert.equal(kimiOutput.headers["x-kimi-session-id"], "sess-1");

    const otherOutput = { headers: {} as Record<string, string | undefined> };
    await hooks["chat.headers"](
      { model: { providerID: "openai" }, sessionID: "sess-2" },
      otherOutput,
    );
    assert.deepEqual(otherOutput.headers, {});
  });

  it("re-derives endpoints on hook reload when protocol or region options change", async () => {
    const env = makeEnv();
    await withEnv(env, async () => {
      const calls = stubGlobalFetch((call) => {
        if (call.url.endsWith("/models")) return jsonResponse(CATALOG_RESPONSE);
        throw new Error(`unexpected request: ${call.url}`);
      });
      const first = await KimiCodePlugin({}, { protocol: "responses", region: "mainland-cn" });
      const second = await KimiCodePlugin({}, { protocol: "anthropic", region: "global" });

      const account = {
        type: "oauth",
        access: "access",
        refresh: "refresh",
        expires: Date.now() + 60_000,
        metadata: { region: "auto" },
      };
      const firstLoader = await first.auth.loader!(async () => account);
      const secondLoader = await second.auth.loader!(async () => account);
      assert.equal(firstLoader.baseURL, "https://api.kimi.com/coding/v1");
      assert.equal(secondLoader.baseURL, "https://api.kimi.ai/coding/v1");

      const firstModels = await first.provider.models({ models: {} }, { auth: account });
      const secondModels = await second.provider.models({ models: {} }, { auth: account });
      assert.equal(firstModels["k3"]?.api.npm, "@ai-sdk/openai");
      assert.equal(firstModels["k3"]?.api.url, "https://api.kimi.com/coding/v1");
      assert.equal(secondModels["k3"]?.api.npm, "@ai-sdk/anthropic");
      assert.equal(secondModels["k3"]?.api.url, "https://api.kimi.ai/coding/v1");
      assert.deepEqual(
        calls.map((call) => call.url),
        ["https://api.kimi.com/coding/v1/models", "https://api.kimi.ai/coding/v1/models"],
      );
    });
  });

  it("exposes test helpers only through the non-function _internal export", () => {
    assert.equal(typeof _internal.loadKimiNativeConfig, "function");
    assert.equal(typeof _internal.createKimiLoader, "function");
    assert.equal(_internal.parseRegionChoice("global", "auto"), "global");
    const mapped = _internal.toOAuthSuccess(
      { access: "a", refresh: "r", expires: 123, extras: {} },
      "global",
    );
    assert.deepEqual(mapped, {
      type: "success",
      access: "a",
      refresh: "r",
      expires: 123,
      region: "global",
      metadata: { region: "global" },
    });
  });
});
