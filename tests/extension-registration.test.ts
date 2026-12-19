import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import * as entry from "../index.ts";
import { PROVIDER_ID } from "../src/constants.ts";

// Magpie/OpenCode treat every exported function as a plugin entry point.
// Legacy Pi runtime registration tests were superseded by the native Magpie
// contract below; behavioral coverage lives in tests/native-*.test.ts.
describe("native extension registration", () => {
  it("exports only KimiCodePlugin as a plugin function plus the _internal test bag", () => {
    const keys = Object.keys(entry).sort();
    assert.deepEqual(keys, ["KimiCodePlugin", "_internal"]);
    assert.equal(typeof entry.KimiCodePlugin, "function");

    // Magpie also invokes exported `{ server() {} }` objects; `_internal`
    // must stay a plain bag of helpers so the host ignores it.
    assert.equal(typeof entry._internal, "object");
    assert.notEqual(entry._internal, null);
    assert.equal("server" in entry._internal, false);
    assert.equal(Object.values(entry).filter((value) => typeof value === "function").length, 1);
  });

  it("returns the native Magpie hook surface for provider kimi-coding", async () => {
    const hooks = await entry.KimiCodePlugin({}, {});
    assert.equal(typeof hooks.config, "function");
    assert.equal(hooks.auth.provider, PROVIDER_ID);
    assert.equal(hooks.provider.id, PROVIDER_ID);
    assert.equal(typeof hooks.provider.models, "function");
    assert.equal(typeof hooks.auth.refresh, "function");
    assert.equal(typeof hooks.auth.loader, "function");
    assert.equal(typeof hooks.auth.usage, "function");
    assert.equal(typeof hooks["chat.headers"], "function");

    const [oauth, apiKey] = hooks.auth.methods;
    assert.equal(oauth?.type, "oauth");
    assert.equal(apiKey?.type, "api");
    for (const method of [oauth, apiKey]) {
      const regionPrompt = method?.prompts?.find((prompt) => prompt.key === "region");
      assert.equal(regionPrompt?.type, "select");
      assert.deepEqual(
        regionPrompt?.options.map((option) => option.value),
        ["auto", "mainland-cn", "global"],
      );
    }
  });

  it("registers the default Responses provider with Coding fallback models", async () => {
    const hooks = await entry.KimiCodePlugin({}, {});
    const cfg: Record<string, any> = {};
    await hooks.config(cfg);

    const provider = cfg.provider[PROVIDER_ID];
    assert.equal(provider.npm, "@ai-sdk/openai");
    assert.equal(provider.api, "https://api.kimi.com/coding/v1");
    assert.deepEqual(Object.keys(provider.models), [
      "kimi-for-coding",
      "kimi-for-coding-highspeed",
      "k3",
    ]);
    assert.equal(provider.models["k3"].limit.context, 262_144);
    assert.equal(provider.models["k3"].limit.output, 262_144);
    assert.equal(provider.models["k3"].reasoning, true);
    assert.equal(provider.models["k3"].tool_call, true);

    const existing = { name: "User Override" };
    const customCfg: Record<string, any> = { provider: { [PROVIDER_ID]: existing } };
    await hooks.config(customCfg);
    assert.equal(customCfg.provider[PROVIDER_ID], existing);
  });

  it("keeps the native entry graph free of Pi runtime imports", () => {
    for (const file of ["../index.ts", "../src/native-fetch.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      assert.equal(source.includes("@earendil-works/"), false, file);
      assert.equal(
        /from ["']\.\/src\/(stream|oauth|models|usage)\.ts["']/.test(source),
        false,
        file,
      );
    }
  });
});
