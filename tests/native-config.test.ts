import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  ConfigError,
  DEFAULT_KIMI_CODE_CONFIG,
  DEFAULT_KIMI_PLUGIN_OPTIONS,
  getKimiSdkPackage,
  loadKimiNativeConfig,
  resolveKimiAccountRegion,
  resolveKimiDefaultRegion,
  resolveKimiNativeBaseUrl,
} from "../src/config.ts";

describe("native Kimi Code plugin options", () => {
  it("applies code defaults when Magpie leaves options undefined or empty", () => {
    for (const input of [undefined, null, {}]) {
      const config = loadKimiNativeConfig(input, {});
      assert.equal(config.protocol, "responses");
      assert.equal(config.region, "auto");
      assert.equal(config.uploads.thresholdBytes, 1_048_576);
      assert.equal(config.model.thinkingKeep, "all");
      assert.deepEqual(config.model.generation, {});
      assert.deepEqual(config.customHeaders, {});
      assert.equal(config.model.contextWindow, 262_144);
      assert.equal(config.model.maxTokens, 32_000);
      assert.equal(config.model.reasoning, true);
      assert.deepEqual(config.model.input, ["text", "image"]);
      assert.equal(config.cacheRetention, "short");
    }
    assert.equal(DEFAULT_KIMI_PLUGIN_OPTIONS.protocol, "responses");
    assert.equal(DEFAULT_KIMI_PLUGIN_OPTIONS.region, "auto");
  });

  it("returns fresh objects so mutating one load never leaks into later loads", () => {
    const first = loadKimiNativeConfig({}, {});
    first.model.input.push("video");
    first.model.reasoningMap.high.effort = "mutated";
    first.customHeaders["x-test"] = "1";

    const second = loadKimiNativeConfig({}, {});
    assert.deepEqual(second.model.input, ["text", "image"]);
    assert.equal(second.model.reasoningMap.high.effort, "high");
    assert.deepEqual(second.customHeaders, {});
    assert.deepEqual(DEFAULT_KIMI_CODE_CONFIG.model.input, ["text", "image"]);
  });

  it("uses environment variables only as fallbacks when options are unset", () => {
    const env = {
      KIMI_CODE_PROTOCOL: "anthropic",
      KIMI_CODE_UPLOAD_THRESHOLD_BYTES: "4096",
      KIMI_MODEL_THINKING_KEEP: "null",
      KIMI_MODEL_TEMPERATURE: "0.4",
      KIMI_MODEL_TOP_P: "0.8",
      KIMI_MODEL_MAX_COMPLETION_TOKENS: "2048",
      KIMI_MODEL_MAX_CONTEXT_SIZE: "131072",
      PI_CACHE_RETENTION: "long",
    };
    const fromEnv = loadKimiNativeConfig({}, env);
    assert.equal(fromEnv.protocol, "anthropic");
    assert.equal(fromEnv.uploads.thresholdBytes, 4096);
    assert.equal(fromEnv.model.thinkingKeep, null);
    assert.deepEqual(fromEnv.model.generation, {
      temperature: 0.4,
      topP: 0.8,
      maxCompletionTokens: 2048,
    });
    assert.equal(fromEnv.model.contextWindow, 131_072);
    assert.equal(fromEnv.cacheRetention, "long");

    const overridden = loadKimiNativeConfig(
      {
        protocol: "openai",
        uploadThresholdBytes: 512,
        thinkingKeep: "last",
        generation: { temperature: 0.9 },
        contextWindow: 65536,
        cacheRetention: "none",
      },
      env,
    );
    assert.equal(overridden.protocol, "openai");
    assert.equal(overridden.uploads.thresholdBytes, 512);
    assert.equal(overridden.model.thinkingKeep, "last");
    assert.deepEqual(overridden.model.generation, {
      temperature: 0.9,
      topP: 0.8,
      maxCompletionTokens: 2048,
    });
    assert.equal(overridden.model.contextWindow, 65_536);
    assert.equal(overridden.cacheRetention, "none");
  });

  it("falls back to responses for an unrecognized KIMI_CODE_PROTOCOL env value", () => {
    assert.equal(loadKimiNativeConfig({}, { KIMI_CODE_PROTOCOL: "chat" }).protocol, "responses");
  });

  it("accepts a full valid option set", () => {
    const config = loadKimiNativeConfig(
      {
        protocol: "openai",
        region: "global",
        uploadThresholdBytes: 2048,
        thinkingKeep: "none",
        generation: { temperature: 0.2, topP: 0.95, maxCompletionTokens: 4096 },
        customHeaders: { "X-Team": " alpha ", "x-trace-id": "t-1" },
        contextWindow: 131_072,
        maxTokens: 8192,
        input: ["image", "text"],
        reasoning: false,
        cacheRetention: "none",
      },
      {},
    );
    assert.equal(config.protocol, "openai");
    assert.equal(config.region, "global");
    assert.equal(config.uploads.thresholdBytes, 2048);
    assert.equal(config.model.thinkingKeep, "none");
    assert.deepEqual(config.model.generation, {
      temperature: 0.2,
      topP: 0.95,
      maxCompletionTokens: 4096,
    });
    assert.deepEqual(config.customHeaders, { "X-Team": "alpha", "x-trace-id": "t-1" });
    assert.equal(config.model.contextWindow, 131_072);
    assert.equal(config.model.maxTokens, 8192);
    assert.deepEqual(config.model.input, ["image", "text"]);
    assert.equal(config.model.reasoning, false);
    assert.equal(config.cacheRetention, "none");
  });

  it("rejects non-object options and unknown keys with actionable ConfigErrors", () => {
    for (const bad of ["responses", 42, [], true]) {
      assert.throws(
        () => loadKimiNativeConfig(bad, {}),
        (error: unknown) => error instanceof ConfigError && /plain JSON object/.test(error.message),
      );
    }
    assert.throws(
      () => loadKimiNativeConfig({ protcol: "openai" }, {}),
      (error: unknown) =>
        error instanceof ConfigError &&
        /options\.protcol/.test(error.message) &&
        /unknown option/.test(error.message),
    );
  });

  it("strictly validates protocol, region, thresholds, thinkingKeep, and model scalars", () => {
    const invalid: Array<[Record<string, unknown>, RegExp]> = [
      [{ protocol: "chat" }, /options\.protocol/],
      [{ region: "us" }, /options\.region/],
      [{ uploadThresholdBytes: 0 }, /options\.uploadThresholdBytes/],
      [{ uploadThresholdBytes: -10 }, /options\.uploadThresholdBytes/],
      [{ uploadThresholdBytes: 1.5 }, /options\.uploadThresholdBytes/],
      [{ uploadThresholdBytes: "1024" }, /options\.uploadThresholdBytes/],
      [{ thinkingKeep: "everything" }, /options\.thinkingKeep/],
      [{ contextWindow: 0 }, /options\.contextWindow/],
      [{ maxTokens: -1 }, /options\.maxTokens/],
      [{ input: [] }, /options\.input/],
      [{ input: ["audio"] }, /options\.input/],
      [{ reasoning: "yes" }, /options\.reasoning/],
      [{ cacheRetention: "forever" }, /options\.cacheRetention/],
    ];
    for (const [options, pattern] of invalid) {
      assert.throws(
        () => loadKimiNativeConfig(options, {}),
        (error: unknown) => error instanceof ConfigError && pattern.test(error.message),
        JSON.stringify(options),
      );
    }
  });

  it("strictly validates generation options", () => {
    const invalid: Array<[Record<string, unknown>, RegExp]> = [
      [{ generation: [] }, /options\.generation/],
      [{ generation: { temperature: "hot" } }, /options\.generation\.temperature/],
      [{ generation: { topP: Number.NaN } }, /options\.generation\.topP/],
      [{ generation: { maxCompletionTokens: 0 } }, /options\.generation\.maxCompletionTokens/],
      [{ generation: { maxTokens: 100 } }, /options\.generation\.maxTokens/],
    ];
    for (const [options, pattern] of invalid) {
      assert.throws(
        () => loadKimiNativeConfig(options, {}),
        (error: unknown) => error instanceof ConfigError && pattern.test(error.message),
        JSON.stringify(options),
      );
    }
  });

  it("strictly validates custom headers against bad names, reserved names, and injection", () => {
    const invalid: Array<[Record<string, unknown>, RegExp]> = [
      [{ customHeaders: [] }, /options\.customHeaders/],
      [{ customHeaders: { "bad header": "x" } }, /invalid HTTP header name/],
      [{ customHeaders: { Authorization: "Bearer x" } }, /managed by the Kimi Code plugin/],
      [{ customHeaders: { "x-api-key": "x" } }, /managed by the Kimi Code plugin/],
      [{ customHeaders: { "X-Msh-Device-Id": "x" } }, /managed by the Kimi Code plugin/],
      [{ customHeaders: { "X-Empty": "   " } }, /non-empty string/],
      [{ customHeaders: { "X-Num": 123 } }, /non-empty string/],
      [{ customHeaders: { "X-Bad": "a\r\nInjected: 1" } }, /control characters/],
    ];
    for (const [options, pattern] of invalid) {
      assert.throws(
        () => loadKimiNativeConfig(options, {}),
        (error: unknown) => error instanceof ConfigError && pattern.test(error.message),
        JSON.stringify(options),
      );
    }
  });

  it("resolves default and per-account regions with explicit account metadata winning", () => {
    assert.equal(resolveKimiDefaultRegion({ region: "auto" }, {}), "mainland-cn");
    assert.equal(
      resolveKimiDefaultRegion({ region: "auto" }, { KIMI_CODE_REGION: "global" }),
      "global",
    );
    assert.equal(
      resolveKimiDefaultRegion({ region: "mainland-cn" }, { KIMI_CODE_REGION: "global" }),
      "mainland-cn",
    );
    assert.equal(
      resolveKimiAccountRegion({ metadata: { region: "global" } }, { region: "mainland-cn" }),
      "global",
    );
    assert.equal(
      resolveKimiAccountRegion({ region: "global" }, { region: "mainland-cn" }),
      "global",
    );
    assert.equal(
      resolveKimiAccountRegion({ metadata: { region: "auto" } }, { region: "global" }, {}),
      "global",
    );
    assert.equal(resolveKimiAccountRegion(undefined, { region: "auto" }, {}), "mainland-cn");
  });

  it("maps wire protocols to AI SDK packages and derives region-specific base URLs", () => {
    assert.equal(getKimiSdkPackage("responses"), "@ai-sdk/openai");
    assert.equal(getKimiSdkPackage("anthropic"), "@ai-sdk/anthropic");
    assert.equal(getKimiSdkPackage("openai"), "@ai-sdk/openai-compatible");

    assert.equal(
      resolveKimiNativeBaseUrl("responses", "mainland-cn", {}),
      "https://api.kimi.com/coding/v1",
    );
    assert.equal(
      resolveKimiNativeBaseUrl("openai", "mainland-cn", {}),
      "https://api.kimi.com/coding/v1",
    );
    assert.equal(
      resolveKimiNativeBaseUrl("anthropic", "mainland-cn", {}),
      "https://api.kimi.com/coding/v1",
    );
    assert.equal(
      resolveKimiNativeBaseUrl("responses", "global", {}),
      "https://api.kimi.ai/coding/v1",
    );
    assert.equal(
      resolveKimiNativeBaseUrl("anthropic", "global", {}),
      "https://api.kimi.ai/coding/v1",
    );
    assert.equal(
      resolveKimiNativeBaseUrl("responses", "global", {
        KIMI_BASE_URL: "https://proxy.example/coding/v1/",
      }),
      "https://proxy.example/coding/v1",
    );
  });
});
