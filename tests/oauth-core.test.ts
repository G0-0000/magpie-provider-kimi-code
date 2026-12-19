import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type { KimiOAuthExtras } from "../src/models-core.ts";
import {
  KimiLoginRequiredError,
  authorizeDeviceFlow,
  loginKimiCodeCore,
  readKimiCliCredentials,
  refreshSidecarAndPeerRecover,
  refreshWithRetry,
  reuseKimiCliCredentials,
} from "../src/oauth-core.ts";

type FetchCall = { url: string; init?: RequestInit };

const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeFixture(extraEnv: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kimi-oauth-core-"));
  tempDirs.push(dir);
  const kimiHome = join(dir, "kimi-code");
  const credentialPath = join(kimiHome, "credentials", "kimi-code.json");
  const env: NodeJS.ProcessEnv = {
    KIMI_CODE_HOME: kimiHome,
    KIMI_SHARE_DIR: join(dir, "legacy-kimi"),
    KIMI_CODE_OAUTH_HOST: "https://auth.example.com",
    KIMI_CODE_BASE_URL: "https://api.example.com/coding/v1",
    ...extraEnv,
  };
  return {
    dir,
    kimiHome,
    credentialPath,
    env,
    writeCredential(credential: Record<string, unknown>, path = credentialPath) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(credential), "utf8");
    },
    readCredential(path = credentialPath) {
      return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    },
  };
}

function mockFetch(responder: (call: FetchCall) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const call: FetchCall = { url, init };
    calls.push(call);
    return responder(call);
  }) as typeof fetch;
  return calls;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function tokenBody(access: string, refresh: string, expiresIn = 900) {
  return {
    access_token: access,
    refresh_token: refresh,
    expires_in: expiresIn,
    scope: "kimi-code",
    token_type: "Bearer",
  };
}

const fixedExtras: KimiOAuthExtras = {
  wireModelId: "kimi-for-coding",
  modelDisplay: "Kimi For Coding",
};

const discoverFixedExtras = async () => fixedExtras;

describe("oauth-core module boundary", () => {
  it("has no Pi runtime or Pi facade imports", () => {
    const source = readFileSync(new URL("../src/oauth-core.ts", import.meta.url), "utf8");
    assert.equal(source.includes("@earendil-works/"), false);
    assert.equal(source.includes("./oauth.ts"), false);
  });
});

describe("authorizeDeviceFlow", () => {
  it("handles authorization_pending, slow_down (+5s), and expired_token restart, then persists 0600", async () => {
    const f = makeFixture();
    let deviceAuthCalls = 0;
    const polledDeviceCodes: string[] = [];
    mockFetch(({ url, init }) => {
      if (url.endsWith("/api/oauth/device_authorization")) {
        deviceAuthCalls++;
        return jsonResponse({
          user_code: `CODE-${deviceAuthCalls}`,
          device_code: `device-${deviceAuthCalls}`,
          verification_uri: "https://auth.example.com/device",
          verification_uri_complete: `https://auth.example.com/device?user_code=CODE-${deviceAuthCalls}`,
          expires_in: 600,
          interval: 1,
        });
      }
      assert.equal(url, "https://auth.example.com/api/oauth/token");
      const deviceCode = new URLSearchParams(String(init?.body)).get("device_code")!;
      polledDeviceCodes.push(deviceCode);
      if (deviceCode === "device-1") {
        if (polledDeviceCodes.length === 1) {
          return jsonResponse({ error: "authorization_pending" }, 400);
        }
        if (polledDeviceCodes.length === 2) {
          return jsonResponse({ error: "slow_down" }, 400);
        }
        return jsonResponse({ error: "expired_token" }, 400);
      }
      return jsonResponse(tokenBody("access-2", "refresh-2"));
    });

    const urls: string[] = [];
    const progress: string[] = [];
    const waits: number[] = [];
    const result = await authorizeDeviceFlow({
      env: f.env,
      region: "mainland-cn",
      onAuthUrl: (info) => urls.push(info.url),
      onProgress: (message) => progress.push(message),
      sleep: async (ms) => {
        waits.push(ms);
      },
      discoverExtras: discoverFixedExtras,
    });

    assert.equal(deviceAuthCalls, 2);
    assert.deepEqual(polledDeviceCodes, ["device-1", "device-1", "device-1", "device-2"]);
    assert.deepEqual(urls, [
      "https://auth.example.com/device?user_code=CODE-1",
      "https://auth.example.com/device?user_code=CODE-2",
    ]);
    assert.deepEqual(waits, [1000, 6000]);
    assert.ok(progress.includes("Waiting for authorization..."));
    assert.ok(progress.includes("Device code expired, restarting..."));
    assert.equal(result.access, "access-2");
    assert.equal(result.refresh, "refresh-2");
    assert.ok(result.expires > Date.now());
    assert.deepEqual(result.extras, fixedExtras);

    const stored = f.readCredential();
    assert.equal(stored.access_token, "access-2");
    assert.equal(stored.refresh_token, "refresh-2");
    assert.equal(statSync(f.credentialPath).mode & 0o777, 0o600);
    assert.deepEqual(readKimiCliCredentials(f.env)?.access_token, "access-2");
  });

  it("rejects non-web verification URLs before invoking onAuthUrl", async () => {
    const f = makeFixture();
    mockFetch(() =>
      jsonResponse({
        user_code: "ABCD-EFGH",
        device_code: "device-1",
        verification_uri: "https://auth.example.com/device",
        verification_uri_complete: "file:///etc/passwd",
        expires_in: 600,
        interval: 1,
      }),
    );
    let notified = false;

    await assert.rejects(
      authorizeDeviceFlow({
        env: f.env,
        onAuthUrl: () => {
          notified = true;
        },
      }),
      /non-web verification URL/,
    );
    assert.equal(notified, false);
    assert.equal(existsSync(f.credentialPath), false);
  });

  it("aborts an in-flight poll promptly without writing credentials", async () => {
    const f = makeFixture();
    let tokenPolls = 0;
    mockFetch(({ url }) => {
      if (url.endsWith("/api/oauth/device_authorization")) {
        return jsonResponse({
          user_code: "ABCD-EFGH",
          device_code: "device-1",
          verification_uri: "https://auth.example.com/device",
          expires_in: 600,
          interval: 60,
        });
      }
      tokenPolls++;
      return jsonResponse({ error: "authorization_pending" }, 400);
    });

    const controller = new AbortController();
    const pending = authorizeDeviceFlow({
      env: f.env,
      signal: controller.signal,
      onAuthUrl: () => {},
      onProgress: (message) => {
        if (message === "Waiting for authorization...") {
          setTimeout(() => controller.abort(), 10);
        }
      },
      discoverExtras: discoverFixedExtras,
    });

    await assert.rejects(pending, (error: unknown) => {
      assert.equal(controller.signal.aborted, true);
      assert.equal(error, controller.signal.reason);
      return true;
    });
    assert.equal(tokenPolls, 1);
    assert.equal(existsSync(f.credentialPath), false);
  });
});

describe("CLI credential reuse", () => {
  it("reuses a fresh CLI credential against the per-account region without starting device auth", async () => {
    const f = makeFixture({ KIMI_CODE_OAUTH_HOST: "", KIMI_CODE_BASE_URL: "" });
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    f.writeCredential({
      access_token: "cli-access",
      refresh_token: "cli-refresh",
      expires_at: expiresAt,
      token_type: "Bearer",
    });
    const calls = mockFetch(({ url, init }) => {
      assert.equal(url, "https://api.kimi.ai/coding/v1/me");
      assert.equal((init!.headers as Record<string, string>).Authorization, "Bearer cli-access");
      return jsonResponse({ user_id: "u1" });
    });

    let notified = false;
    const result = await loginKimiCodeCore({
      env: f.env,
      region: "global",
      onAuthUrl: () => {
        notified = true;
      },
      discoverExtras: discoverFixedExtras,
    });

    assert.equal(notified, false);
    assert.equal(calls.length, 1);
    assert.equal(result.access, "cli-access");
    assert.equal(result.refresh, "cli-refresh");
    assert.equal(result.expires, expiresAt * 1000);
    assert.deepEqual(result.extras, fixedExtras);
  });

  it("refreshes a CLI credential inside the 60s freshness buffer under the sidecar lock", async () => {
    const f = makeFixture();
    f.writeCredential({
      access_token: "expiring-access",
      refresh_token: "expiring-refresh",
      expires_at: Math.floor(Date.now() / 1000) + 30,
    });
    const calls = mockFetch(({ url, init }) => {
      if (url.endsWith("/api/oauth/token")) {
        const body = new URLSearchParams(String(init?.body));
        assert.equal(body.get("grant_type"), "refresh_token");
        assert.equal(body.get("refresh_token"), "expiring-refresh");
        return jsonResponse(tokenBody("refreshed-access", "refreshed-refresh"));
      }
      assert.equal(url, "https://api.example.com/coding/v1/me");
      return jsonResponse({});
    });

    const result = await reuseKimiCliCredentials({
      env: f.env,
      region: "mainland-cn",
      sleep: async () => {},
      discoverExtras: discoverFixedExtras,
    });

    assert.equal(calls.length, 2);
    assert.equal(result?.access, "refreshed-access");
    assert.equal(result?.refresh, "refreshed-refresh");
    const stored = f.readCredential();
    assert.equal(stored.access_token, "refreshed-access");
    assert.equal(stored.refresh_token, "refreshed-refresh");
    assert.equal(statSync(f.credentialPath).mode & 0o777, 0o600);
  });

  it("reads legacy KIMI_SHARE_DIR credentials read-only when no kimi-code credential exists", async () => {
    const f = makeFixture();
    const legacyPath = join(f.env.KIMI_SHARE_DIR!, "credentials", "kimi-code.json");
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    f.writeCredential(
      {
        access_token: "legacy-access",
        refresh_token: "legacy-refresh",
        expires_at: expiresAt,
      },
      legacyPath,
    );
    mockFetch(() => jsonResponse({}));

    const result = await reuseKimiCliCredentials({
      env: f.env,
      region: "mainland-cn",
      discoverExtras: discoverFixedExtras,
    });

    assert.equal(result?.access, "legacy-access");
    assert.equal(existsSync(f.credentialPath), false);
  });

  it("does not persist a refreshed token that fails the target-region probe", async () => {
    const f = makeFixture();
    f.writeCredential({
      access_token: "expired-access",
      refresh_token: "expired-refresh",
      expires_at: 1,
    });
    mockFetch(({ url }) => {
      if (url.endsWith("/api/oauth/token")) {
        return jsonResponse(tokenBody("cross-region-access", "cross-region-refresh"));
      }
      return new Response("unauthorized", { status: 401 });
    });

    const progress: string[] = [];
    const result = await reuseKimiCliCredentials({
      env: f.env,
      region: "global",
      onProgress: (message) => progress.push(message),
      sleep: async () => {},
      discoverExtras: discoverFixedExtras,
    });

    assert.equal(result, null);
    assert.equal(f.readCredential().access_token, "expired-access");
    assert.ok(
      progress.includes(
        "Refreshed Kimi credentials are not valid for the configured region, starting a fresh login.",
      ),
    );
  });
});

describe("refreshWithRetry", () => {
  it("classifies 401, 403, and invalid_grant as KimiLoginRequiredError without retrying", async () => {
    const f = makeFixture();
    const cases: Array<{ status: number; body: unknown }> = [
      { status: 401, body: { error: "unauthorized" } },
      { status: 403, body: { error: "forbidden" } },
      { status: 400, body: { error: "invalid_grant" } },
    ];

    for (const testCase of cases) {
      let attempts = 0;
      mockFetch(() => {
        attempts++;
        return jsonResponse(testCase.body, testCase.status);
      });
      await assert.rejects(
        refreshWithRetry("revoked-refresh", {
          env: f.env,
          sleep: async () => {
            throw new Error("must not back off on login-required errors");
          },
        }),
        (error: unknown) => {
          assert.ok(error instanceof KimiLoginRequiredError);
          return true;
        },
      );
      assert.equal(attempts, 1);
    }
  });

  it("backs off exponentially across retryable statuses and preserves the last error as cause", async () => {
    const f = makeFixture();
    const retryable = [429, 500, 502, 503, 504];

    for (const status of retryable) {
      let attempts = 0;
      const waits: number[] = [];
      mockFetch(() => {
        attempts++;
        return new Response("busy", { status });
      });

      await assert.rejects(
        refreshWithRetry("refresh-1", {
          env: f.env,
          maxRetries: 3,
          sleep: async (ms) => {
            waits.push(ms);
          },
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /Token refresh failed after retries\./);
          const cause = error.cause;
          assert.ok(cause instanceof Error);
          assert.match(cause.message, new RegExp(`Token refresh retryable: ${status}`));
          return true;
        },
      );
      assert.equal(attempts, 3);
      assert.deepEqual(waits, [1000, 2000]);
    }
  });

  it("honors per-account region while letting an explicit OAuth host env win", async () => {
    const f = makeFixture({ KIMI_CODE_OAUTH_HOST: "" });
    const hosts: string[] = [];
    mockFetch(({ url }) => {
      hosts.push(url);
      return jsonResponse(tokenBody("a", "r"));
    });

    await refreshWithRetry("r", { env: f.env, region: "global" });
    await refreshWithRetry("r", {
      env: { ...f.env, KIMI_CODE_OAUTH_HOST: "https://auth.override.example.com" },
      region: "global",
    });

    assert.deepEqual(hosts, [
      "https://auth.kimi.ai/api/oauth/token",
      "https://auth.override.example.com/api/oauth/token",
    ]);
  });
});

describe("refreshSidecarAndPeerRecover", () => {
  it("adopts an already-rotated valid peer credential without calling the token endpoint", async () => {
    const f = makeFixture();
    const peerExpiresAt = Math.floor(Date.now() / 1000) + 900;
    f.writeCredential({
      access_token: "peer-access",
      refresh_token: "peer-refresh",
      expires_at: peerExpiresAt,
    });
    const calls = mockFetch(() => {
      throw new Error("token endpoint must not be called when a peer already rotated");
    });

    const result = await refreshSidecarAndPeerRecover(
      { access: "stale-access", refresh: "refresh-0", expires: Date.now() - 1 },
      { env: f.env, discoverExtras: discoverFixedExtras },
    );

    assert.equal(calls.length, 0);
    assert.equal(result?.access, "peer-access");
    assert.equal(result?.refresh, "peer-refresh");
    assert.equal(result?.expires, peerExpiresAt * 1000);
    assert.deepEqual(result?.extras, fixedExtras);
  });

  it("recovers from a peer rotation when the lock is disabled and our exchange gets invalid_grant", async () => {
    const f = makeFixture({ KIMI_DISABLE_OAUTH_LOCK: "1" });
    f.writeCredential({
      access_token: "stale-access",
      refresh_token: "refresh-0",
      expires_at: Math.floor(Date.now() / 1000) - 1,
    });
    mockFetch(() => {
      // Simulate the official CLI winning the race and rotating the shared file.
      f.writeCredential({
        access_token: "peer-access",
        refresh_token: "peer-refresh",
        expires_at: Math.floor(Date.now() / 1000) + 900,
      });
      return jsonResponse({ error: "invalid_grant" }, 400);
    });

    const result = await refreshSidecarAndPeerRecover(
      { access: "stale-access", refresh: "refresh-0", expires: Date.now() - 1 },
      { env: f.env, sleep: async () => {}, discoverExtras: discoverFixedExtras },
    );

    assert.equal(result?.access, "peer-access");
    assert.equal(result?.refresh, "peer-refresh");
    assert.equal(f.readCredential().access_token, "peer-access");
  });

  it("keeps a newer peer credential written while our refresh was in flight instead of clobbering it", async () => {
    const f = makeFixture({ KIMI_DISABLE_OAUTH_LOCK: "1" });
    f.writeCredential({
      access_token: "stale-access",
      refresh_token: "refresh-0",
      expires_at: Math.floor(Date.now() / 1000) - 1,
    });
    mockFetch(() => {
      f.writeCredential({
        access_token: "peer-access",
        refresh_token: "peer-refresh",
        expires_at: Math.floor(Date.now() / 1000) + 900,
      });
      return jsonResponse(tokenBody("our-access", "our-refresh"));
    });

    const result = await refreshSidecarAndPeerRecover(
      { access: "stale-access", refresh: "refresh-0", expires: Date.now() - 1 },
      { env: f.env, sleep: async () => {}, discoverExtras: discoverFixedExtras },
    );

    assert.equal(result?.access, "peer-access");
    assert.equal(result?.refresh, "peer-refresh");
    const stored = f.readCredential();
    assert.equal(stored.access_token, "peer-access");
    assert.equal(stored.refresh_token, "peer-refresh");
  });
});
