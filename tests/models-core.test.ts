import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";

import { DEFAULT_KIMI_CODE_CONFIG } from "../src/config.ts";
import {
  DEFAULT_KIMI_MODEL_CONFIG,
  KIMI_MODEL_CATALOG_VERSION,
  MODEL_COST,
  applyKimiModelMetadata,
  buildKimiProviderModels,
  buildThinkingLevelMap,
  catalogModelIds,
  discoverKimiModelMetadata,
  getDefaultKimiModelDisplayName,
  hasKimiModelMetadata,
  isKimiK3FamilyModel,
  resolveKimiModelCost,
} from "../src/models-core.ts";

type FetchCall = { url: string; init?: RequestInit };

const originalFetch = globalThis.fetch;
let calls: FetchCall[] = [];

function mockFetch(responder: (call: FetchCall) => Response | Promise<Response>) {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const call: FetchCall = { url, init };
    calls.push(call);
    return responder(call);
  }) as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  delete process.env.KIMI_CODE_BASE_URL;
  delete process.env.KIMI_BASE_URL;
  delete process.env.KIMI_MODEL_NAME;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("models-core module boundary", () => {
  it("has no Pi runtime, Pi config, or Pi auth facade imports", () => {
    const source = readFileSync(new URL("../src/models-core.ts", import.meta.url), "utf8");
    assert.equal(source.includes("@earendil-works/"), false);
    assert.equal(source.includes("./config.ts"), false);
    assert.equal(source.includes("./oauth.ts"), false);
    assert.equal(source.includes("process.env.KIMI_MODEL_NAME"), false);
  });

  it("keeps the neutral default model config in lockstep with the Pi default", () => {
    assert.deepEqual(DEFAULT_KIMI_MODEL_CONFIG, DEFAULT_KIMI_CODE_CONFIG.model);
  });
});

describe("discoverKimiModelMetadata (Magpie options signature)", () => {
  it("resolves the global region endpoint per call without mutating module state", async () => {
    mockFetch(() =>
      jsonResponse({ data: [{ id: "kimi-for-coding", limit: { context: 1048576 } }] }),
    );

    const result = await discoverKimiModelMetadata("tok-global", {
      region: "global",
      protocol: "anthropic",
      env: {},
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "https://api.kimi.ai/coding/v1/models");
    assert.equal(result.contextLength, 1048576);
    assert.equal(result.modelCatalogVersion, KIMI_MODEL_CATALOG_VERSION);
  });

  it("supports the refresh alias and retries 401 once", async () => {
    mockFetch((call) => {
      const headers = call.init?.headers as Record<string, string>;
      return headers.Authorization === "Bearer fresh"
        ? jsonResponse({ data: [{ id: "kimi-for-coding", reasoning: { type: "only" } }] })
        : jsonResponse({ error: "unauthorized" }, 401);
    });
    const refreshed: string[] = [];

    const result = await discoverKimiModelMetadata("stale", {
      env: {},
      refresh: async (token) => {
        refreshed.push(token);
        return "fresh";
      },
    });

    assert.deepEqual(refreshed, ["stale"]);
    assert.equal(calls.length, 2);
    assert.equal(result.supportsThinkingType, "only");
  });

  it("rejects custom base URLs passed directly or through env", async () => {
    mockFetch(() => jsonResponse({ data: [{ id: "kimi-for-coding" }] }));

    assert.deepEqual(
      await discoverKimiModelMetadata("tok", { baseUrl: "https://proxy.example.com/coding/v1" }),
      {},
    );
    assert.deepEqual(
      await discoverKimiModelMetadata("tok", {
        env: { KIMI_CODE_BASE_URL: "https://proxy.example.com/coding/v1" },
      }),
      {},
    );
    assert.equal(calls.length, 0);
  });

  it("times out a stalled response body as well as the initial request", async () => {
    mockFetch(async (_call) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"data":['));
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    assert.deepEqual(await discoverKimiModelMetadata("tok", { env: {}, timeoutMs: 10 }), {});
  });

  it("propagates caller cancellation instead of swallowing it as an empty catalog", async () => {
    mockFetch(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const controller = new AbortController();
    const reason = new Error("caller gave up");
    setTimeout(() => controller.abort(reason), 5);

    await assert.rejects(
      discoverKimiModelMetadata("tok", { env: {}, signal: controller.signal }),
      reason,
    );
  });
});

describe("catalogModelIds + hasKimiModelMetadata", () => {
  it("gates catalog membership on the exact catalog version", () => {
    const current = {
      modelCatalogVersion: KIMI_MODEL_CATALOG_VERSION,
      modelCatalog: {
        "kimi-for-coding": { wireModelId: "kimi-for-coding" },
        "k3-256k": { wireModelId: "k3-256k" },
      },
    };
    assert.deepEqual(catalogModelIds(current), ["kimi-for-coding", "k3-256k"]);
    assert.equal(hasKimiModelMetadata(current), true);

    const stale = { ...current, modelCatalogVersion: KIMI_MODEL_CATALOG_VERSION - 1 };
    assert.deepEqual(catalogModelIds(stale), [
      "kimi-for-coding",
      "kimi-for-coding-highspeed",
      "k3",
    ]);
    assert.equal(hasKimiModelMetadata({}), false);
  });
});

describe("applyKimiModelMetadata window-cap invariant", () => {
  const base = () => ({
    id: "k3",
    name: "Kimi K3",
    reasoning: true,
    input: ["text", "image"],
    cost: resolveKimiModelCost("k3"),
    contextWindow: 262_144,
    maxTokens: 32_000,
  });

  it("tracks context window growth and shrinkage when maxTokens is window-tracked", () => {
    const grown = applyKimiModelMetadata(base(), { contextLength: 1_048_576 });
    assert.equal(grown.maxTokens, 1_048_576);
    assert.ok(grown.maxTokens <= grown.contextWindow);

    const shrunk = applyKimiModelMetadata(grown, { contextLength: 262_144 });
    assert.equal(shrunk.maxTokens, 262_144);
    assert.ok(shrunk.maxTokens <= shrunk.contextWindow);
  });

  it("never overwrites an explicit maxTokens when the window changes", () => {
    const explicit = { ...base(), maxTokens: 8_000 };
    const grown = applyKimiModelMetadata(explicit, { contextLength: 1_048_576 });
    assert.equal(grown.maxTokens, 8_000);
    const shrunk = applyKimiModelMetadata(
      { ...grown, maxTokens: 500_000 },
      { contextLength: 262_144 },
    );
    assert.equal(shrunk.maxTokens, 500_000);
  });

  it("ignores KIMI_MODEL_NAME (documented but unimplemented upstream)", () => {
    process.env.KIMI_MODEL_NAME = "rogue-override";
    const next = applyKimiModelMetadata(base(), { wireModelId: "k3", modelDisplay: "k3" });
    assert.equal(next.id, "k3");
    assert.equal(next.name, "Kimi K3");
  });
});

describe("buildKimiThinkingLevelMap + MODEL_COST", () => {
  it("exposes buildThinkingLevelMap alias and isolated cost copies", () => {
    const map = buildThinkingLevelMap(DEFAULT_KIMI_MODEL_CONFIG.reasoningMap, {
      supportsThinkingType: "both",
      supportEfforts: ["low", "max"],
    });
    assert.deepEqual(map, {
      off: "off",
      minimal: "low",
      low: "low",
      medium: null,
      high: null,
      xhigh: "max",
      max: "max",
    });

    const cost = resolveKimiModelCost("k3");
    cost.input = 999;
    assert.equal(MODEL_COST.k3.input, 3);
  });

  it("resolves K3-family ids, display names, and pricing", () => {
    assert.equal(isKimiK3FamilyModel("k3"), true);
    assert.equal(isKimiK3FamilyModel("k3-256k"), true);
    assert.equal(isKimiK3FamilyModel("k3.1-pro"), true);
    assert.equal(isKimiK3FamilyModel("kimi-k3.2-flash"), true);
    assert.equal(isKimiK3FamilyModel("kimi-for-coding"), false);

    assert.deepEqual(resolveKimiModelCost("k3-256k"), MODEL_COST.k3);
    assert.deepEqual(resolveKimiModelCost("k3.1-pro"), MODEL_COST.k3_1Pro);
    assert.deepEqual(resolveKimiModelCost("k3.1-pro-highspeed"), MODEL_COST.k3_1ProHighSpeed);
    assert.deepEqual(resolveKimiModelCost("k3.2-flash"), MODEL_COST.unknown);
    assert.deepEqual(
      resolveKimiModelCost("k3.9-future", "Kimi K3.9 High Speed"),
      MODEL_COST.unknown,
    );
    assert.deepEqual(
      resolveKimiModelCost("kimi-future", "Kimi Future High Speed"),
      MODEL_COST.highSpeed,
    );

    assert.equal(getDefaultKimiModelDisplayName("k3-256k"), "Kimi K3-256K");
    assert.equal(getDefaultKimiModelDisplayName("k3.1-pro"), "Kimi K3.1 Pro");
    assert.equal(getDefaultKimiModelDisplayName("k3.1-pro-highspeed"), "Kimi K3.1 Pro Highspeed");
    assert.equal(getDefaultKimiModelDisplayName("k3.2-flash"), "Kimi K3.2 Flash");

    const built = buildKimiProviderModels(
      {
        modelCatalogVersion: KIMI_MODEL_CATALOG_VERSION,
        modelCatalog: {
          "k3.1-pro-highspeed": {
            wireModelId: "k3.1-pro-highspeed",
            modelDisplay: "Kimi K3.1 Pro High Speed",
            contextLength: 262_144,
          },
        },
      },
      { env: {} },
    );
    assert.deepEqual(built["k3.1-pro-highspeed"]?.cost, {
      input: 4,
      output: 20,
      cache: { read: 0.2, write: 4 },
    });
  });
});

describe("buildKimiProviderModels", () => {
  const extras = {
    wireModelId: "k2p8-wire",
    modelDisplay: "K2.8 Preview",
    contextLength: 1_048_576,
    supportsThinkingType: "only" as const,
    supportsImageIn: true,
    supportsVideoIn: true,
    supportEfforts: ["low", "high", "max"],
    defaultEffort: "max",
    modelCatalogVersion: KIMI_MODEL_CATALOG_VERSION,
    modelCatalog: {
      "kimi-for-coding": {
        wireModelId: "k2p8-wire",
        modelDisplay: "K2.8 Preview",
        contextLength: 1_048_576,
        supportsThinkingType: "only" as const,
        supportsImageIn: true,
        supportsVideoIn: true,
        supportEfforts: ["low", "high", "max"],
        defaultEffort: "max",
      },
      "k3-256k": {
        wireModelId: "k3-256k",
        modelDisplay: "K3 256K",
        contextLength: 262_144,
        supportsReasoning: false,
      },
    },
  };

  it("maps catalog entries to Magpie provider.models with wire api.id and capped output", () => {
    const models = buildKimiProviderModels(extras, {
      protocol: "openai",
      region: "mainland-cn",
      env: {},
    });

    assert.deepEqual(Object.keys(models), ["kimi-for-coding", "k3-256k"]);
    const coding = models["kimi-for-coding"]!;
    assert.equal(coding.id, "kimi-for-coding");
    assert.equal(coding.api.id, "k2p8-wire");
    assert.equal(coding.api.url, "https://api.kimi.com/coding/v1");
    assert.equal(coding.api.npm, "@ai-sdk/openai-compatible");
    assert.equal(coding.name, "K2.8 Preview");
    assert.deepEqual(coding.limit, { context: 1_048_576, output: 1_048_576 });
    assert.deepEqual(coding.cost, {
      input: 0.95,
      output: 4,
      cache: { read: 0.19, write: 0.95 },
    });
    assert.equal(coding.capabilities.reasoning, true);
    assert.equal(coding.capabilities.attachment, true);
    assert.deepEqual(coding.capabilities.input, {
      text: true,
      image: true,
      video: true,
      audio: false,
      pdf: false,
    });
    assert.deepEqual(coding.variants, {
      minimal: { reasoningEffort: "low" },
      low: { reasoningEffort: "low" },
      medium: { reasoningEffort: "high" },
      high: { reasoningEffort: "high" },
      xhigh: { reasoningEffort: "max" },
      max: { reasoningEffort: "max" },
    });

    const k3 = models["k3-256k"]!;
    assert.equal(k3.api.id, "k3-256k");
    assert.equal(k3.capabilities.reasoning, false);
    assert.deepEqual(k3.variants, {});
  });

  it("preserves explicit maxTokens, anthropic /coding/v1 base URL, and effort variants", () => {
    const models = buildKimiProviderModels(extras, {
      config: { ...DEFAULT_KIMI_MODEL_CONFIG, maxTokens: 16_000 },
      protocol: "anthropic",
      region: "global",
      env: {},
    });

    const coding = models["kimi-for-coding"]!;
    assert.equal(coding.api.url, "https://api.kimi.ai/coding/v1");
    assert.equal(coding.api.npm, "@ai-sdk/anthropic");
    assert.deepEqual(coding.limit, { context: 1_048_576, output: 16_000 });
    assert.deepEqual(coding.variants.low, { effort: "low" });
  });
});
