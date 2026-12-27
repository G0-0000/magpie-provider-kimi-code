import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  buildKimiAuthUsage,
  fetchUsageWindows,
  formatKimiUserInfo,
  parseKimiBoosterWallet,
  parseKimiQuotaWindows,
  parseKimiUserInfo,
} from "../src/usage-core.ts";

const NOW = new Date("2026-12-20T00:00:00Z");
const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type FetchCall = { url: string; init?: RequestInit };

function mockFetch(responder: (call: FetchCall) => Response | Promise<Response>): FetchCall[] {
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

describe("usage-core module boundary", () => {
  it("has no Pi runtime, Pi config, or Pi auth facade imports", () => {
    const source = readFileSync(new URL("../src/usage-core.ts", import.meta.url), "utf8");
    assert.equal(source.includes("@earendil-works/"), false);
    assert.equal(source.includes("./config.ts"), false);
    assert.equal(source.includes("./oauth.ts"), false);
  });
});

describe("buildKimiAuthUsage", () => {
  it("maps quota windows, monthly code split, /me account, and prepaid booster wallet", () => {
    const usage = buildKimiAuthUsage(
      {
        usages: {
          limit_5h: { used_ratio: 0.047931, reset_time: "2026-12-20T05:00:00Z" },
          limit_7d: { used_ratio: "0.195916", reset_time: "2026-12-27T00:00:00Z" },
          limit_month_total: { used_ratio: 0.42, reset_time: "2027-01-01T00:00:00Z" },
          limit_month_code: { used_ratio: 0.21 },
        },
        boosterWallet: {
          balance: { type: "BOOSTER", amount: "20000000000", amountLeft: "10000000000" },
          monthlyChargeLimitEnabled: false,
          monthlyUsed: { currency: "USD", priceInCents: "5000" },
        },
      },
      {
        user_id: "u_123",
        nickname: "moonwalker",
        user_level: 30,
        user_level_name: "Vivace",
        email: "user@example.com",
        goods_version: 1,
      },
      { now: NOW, timeZone: "UTC" },
    );

    assert.equal(usage.user, "moonwalker");
    assert.equal(usage.plan, "Vivace");
    assert.equal(usage.account?.goodsVersion, 1);
    assert.equal(usage.balance, "$100.00");
    assert.equal(usage.windows.length, 4);

    const [fiveHour, weekly, monthly, extra] = usage.windows;
    assert.equal(fiveHour?.name, "5h limit");
    assert.equal(fiveHour?.used, 4.7931);
    assert.equal(fiveHour?.resetsAt, "2026-12-20T05:00:00.000Z");
    assert.equal(fiveHour?.resetSecs, 18_000);
    assert.equal(fiveHour?.span, 18_000);
    assert.match(fiveHour?.display ?? "", /5% used\nResets 5:00am \(UTC\)/);

    assert.equal(weekly?.name, "Weekly limit");
    assert.equal(weekly?.used, 19.5916);
    assert.equal(weekly?.resetSecs, 604_800);
    assert.equal(weekly?.span, 604_800);

    assert.equal(monthly?.name, "Monthly limit");
    assert.equal(monthly?.used, 42);
    assert.equal(monthly?.span, undefined);
    assert.match(monthly?.display ?? "", /kimi 21% · code 21%$/);

    // A prepaid wallet without a monthly cap must not report used: 0 (which
    // Magpie would read as an untouched quota share).
    assert.equal(extra?.name, "Extra Usage");
    assert.equal("used" in (extra ?? {}), false);
    assert.equal(extra?.balance, 100);
    assert.equal(extra?.balanceText, "Balance: $100.00");
    assert.equal(extra?.unit, "USD");
    assert.equal(extra?.aside, true);
    assert.match(extra?.display ?? "", /Monthly limit: Unlimited\nBalance: \$100\.00$/);

    assert.match(usage.summary, /kimi 21% · code 21%/);
    assert.match(usage.summary, /Balance: \$100\.00/);
  });

  it("maps capped booster spending to amount/limit/used and preserves fixed-point precision", () => {
    const usage = buildKimiAuthUsage(
      {
        boosterWallet: {
          balance: { type: "BOOSTER", amount: "9007199255499999", amountLeft: "50000000" },
          monthlyChargeLimitEnabled: true,
          monthlyChargeLimit: { currency: "USD", priceInCents: "20000" },
          monthlyUsed: { currency: "USD", priceInCents: "5000" },
        },
      },
      null,
      { now: NOW },
    );

    const extra = usage.windows[0];
    assert.equal(extra?.used, 25);
    assert.equal(extra?.amount, 50);
    assert.equal(extra?.limit, 200);
    assert.equal(extra?.balance, 0.5);
    assert.equal(usage.balance, "$0.50");
  });

  it("maps legacy usage and limits rows when no quota-model windows exist", () => {
    const usage = buildKimiAuthUsage(
      {
        usage: { name: "Weekly requests", limit: 100, used: 25 },
        limits: [
          {
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: { limit: 10, remaining: 3 },
          },
        ],
      },
      { user_id: "u_1" },
      { now: NOW, timeZone: "UTC" },
    );

    assert.equal(usage.user, "u_1");
    assert.equal(usage.windows.length, 2);
    assert.equal(usage.windows[0]?.name, "Current week");
    assert.equal(usage.windows[0]?.used, 25);
    assert.equal(usage.windows[1]?.name, "Current 5h window");
    assert.equal(usage.windows[1]?.used, 70);
    assert.equal(usage.windows[1]?.span, 18_000);
  });

  it("exposes structured quota and booster parsers", () => {
    const quotas = parseKimiQuotaWindows({
      usages: { limit_5h: { used_ratio: 2, reset_time: "2026-12-20T05:00:00Z" } },
    });
    assert.equal(quotas.get("limit_5h")?.usedRatio, 1);

    const wallet = parseKimiBoosterWallet({
      balance: { type: "BOOSTER", amount: "1", amountLeft: "1" },
    });
    assert.equal(wallet?.balanceCents, 1n);
    assert.equal(
      parseKimiBoosterWallet({
        balance: { type: "BOOSTER", amount: "0", amountLeft: "0" },
      }),
      null,
    );
    assert.equal(
      parseKimiBoosterWallet({
        balance: { type: "BOOSTER", amount: "100", amountLeft: "0" },
      })?.balanceCents,
      0n,
    );
  });

  it("rounds quota percentages, renders past resets as Reset, always shows monthly breakdown, and shows goods_version", () => {
    const usage = buildKimiAuthUsage(
      {
        usages: {
          limit_5h: { used_ratio: 0.041, reset_time: "2026-12-19T23:00:00Z" },
          limit_month_total: { used_ratio: 0.144, reset_time: "2026-12-20T00:00:00Z" },
        },
      },
      null,
      { now: NOW, timeZone: "UTC" },
    );

    const [fiveHour, monthly] = usage.windows;
    assert.match(fiveHour?.display ?? "", /4% used\nReset$/);
    assert.match(monthly?.display ?? "", /14% used\nReset\nkimi 14% · code 0%$/);

    const split = buildKimiAuthUsage(
      {
        usages: {
          limit_month_total: { used_ratio: 0.144 },
          limit_month_code: { used_ratio: 0.066 },
        },
      },
      null,
      { now: NOW, timeZone: "UTC" },
    );
    assert.match(split.windows[0]?.display ?? "", /kimi 8% · code 7%$/);

    const v1 = parseKimiUserInfo({
      user_id: "u_1",
      nickname: "alice",
      user_level: 27,
      user_level_name: " Allegro ",
      goods_version: 1,
    });
    assert.equal(v1 ? formatKimiUserInfo(v1) : "", "alice · Allegro (Lv 27, v1)");
    const v2Only = parseKimiUserInfo({ user_id: "u_2", goods_version: 2 });
    assert.equal(v2Only ? formatKimiUserInfo(v2Only) : "", "u_2 · plan v2");
  });
});

describe("fetchUsageWindows", () => {
  it("fetches /usages and /me for the account region and renews once on 401", async () => {
    const calls = mockFetch((call) => {
      const headers = call.init?.headers as Record<string, string>;
      if (call.url.endsWith("/usages")) {
        return headers.Authorization === "Bearer fresh"
          ? jsonResponse({ usages: { limit_5h: { used_ratio: 0.1 } } })
          : jsonResponse({ error: "unauthorized" }, 401);
      }
      if (call.url.endsWith("/me")) {
        assert.equal(headers.Authorization, "Bearer stale");
        return jsonResponse({ user_id: "u_9", nickname: "nine", user_level_name: "Allegro" });
      }
      throw new Error(`unexpected url: ${call.url}`);
    });
    const refreshed: string[] = [];

    const result = await fetchUsageWindows("stale", {
      region: "global",
      env: {},
      now: NOW,
      timeZone: "UTC",
      refresh: async (token) => {
        refreshed.push(token);
        return "fresh";
      },
    });

    assert.deepEqual(refreshed, ["stale"]);
    assert.equal(calls.length, 3);
    assert.equal(calls[0]?.url, "https://api.kimi.ai/coding/v1/usages");
    assert.equal(calls[1]?.url, "https://api.kimi.ai/coding/v1/me");
    assert.equal(calls[2]?.url, "https://api.kimi.ai/coding/v1/usages");
    assert.equal(result.signIn, "renewed");
    assert.equal(result.error, undefined);
    assert.equal(result.user, "nine");
    assert.equal(result.plan, "Allegro");
    assert.equal(result.windows[0]?.used, 10);
  });

  it("reports signIn expired when 401 persists after refresh", async () => {
    mockFetch(() => jsonResponse({ error: "unauthorized" }, 401));

    const result = await fetchUsageWindows("dead", {
      env: {},
      refresh: async () => null,
    });

    assert.equal(result.signIn, "expired");
    assert.match(result.error ?? "", /^Usage: fetch failed \(401\)$/);
    assert.deepEqual(result.windows, []);
  });

  it("returns expired without fetching when the token is missing", async () => {
    const calls = mockFetch(() => {
      throw new Error("fetch should not run");
    });

    const result = await fetchUsageWindows("", { env: {} });

    assert.equal(calls.length, 0);
    assert.equal(result.signIn, "expired");
    assert.equal(result.error, "missing credentials");
    assert.match(result.summary, /missing credentials/);
  });

  it("propagates caller cancellation", async () => {
    mockFetch(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const controller = new AbortController();
    const reason = new Error("stop reading usage");
    setTimeout(() => controller.abort(reason), 5);

    await assert.rejects(fetchUsageWindows("tok", { env: {}, signal: controller.signal }), reason);
  });

  it("falls back to oauth-core sidecar refresh when no refresh callback is given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kimi-usage-core-"));
    tempDirs.push(dir);
    const env: NodeJS.ProcessEnv = {
      KIMI_CODE_HOME: join(dir, "kimi-code"),
      KIMI_SHARE_DIR: join(dir, "legacy"),
      KIMI_CODE_OAUTH_HOST: "https://auth.example.com",
      KIMI_CODE_BASE_URL: "https://api.example.com/coding/v1",
    };
    const refreshedTokens: string[] = [];
    mockFetch((call) => {
      if (call.url === "https://auth.example.com/api/oauth/token") {
        const body = new URLSearchParams(String(call.init?.body));
        refreshedTokens.push(body.get("refresh_token") ?? "");
        return jsonResponse({
          access_token: "sidecar-fresh",
          refresh_token: "refresh-2",
          expires_in: 900,
          scope: "kimi-code",
          token_type: "Bearer",
        });
      }
      if (call.url.endsWith("/models")) return jsonResponse({ data: [] });
      if (call.url === "https://api.example.com/coding/v1/usages") {
        const headers = call.init?.headers as Record<string, string>;
        return headers.Authorization === "Bearer sidecar-fresh"
          ? jsonResponse({ usages: { limit_7d: { used_ratio: 0.3 } } })
          : jsonResponse({ error: "unauthorized" }, 401);
      }
      if (call.url === "https://api.example.com/coding/v1/me") {
        return jsonResponse({ user_id: "u_sidecar" });
      }
      throw new Error(`unexpected url: ${call.url}`);
    });

    const result = await fetchUsageWindows("stale", {
      env,
      now: NOW,
      credentials: { access: "stale", refresh: "refresh-1", expires: Date.now() - 1_000 },
    });

    assert.deepEqual(refreshedTokens, ["refresh-1"]);
    assert.equal(result.signIn, "renewed");
    assert.equal(result.user, "u_sidecar");
    assert.equal(result.windows[0]?.used, 30);
    const stored = JSON.parse(
      readFileSync(join(env.KIMI_CODE_HOME!, "credentials", "kimi-code.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(stored.access_token, "sidecar-fresh");
    assert.equal(stored.refresh_token, "refresh-2");
  });
});
