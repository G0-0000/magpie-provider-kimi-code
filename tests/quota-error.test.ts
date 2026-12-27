import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  improveKimiErrorMessage,
  isKimiContextOverflowMessage,
  isKimiQuotaExhaustedMessage,
} from "../src/errors.ts";
import { isKimiAuthErrorMessage } from "../src/oauth-core.ts";

describe("Kimi quota error classification", () => {
  it("matches a 429 or 403 carrying exceeded_current_quota_error", () => {
    for (const status of ["429", "403"]) {
      const message = `${status} {"error":{"message":"You have exceeded your current quota","type":"exceeded_current_quota_error"}}`;
      assert.equal(isKimiQuotaExhaustedMessage(message), true);
    }
  });

  it("matches nested anthropic-style error bodies", () => {
    const message =
      'Error: 429 {"error":{"type":"error","error":{"type":"exceeded_current_quota_error","message":"quota exceeded"}}}';
    assert.equal(isKimiQuotaExhaustedMessage(message), true);
  });

  it("matches 403 usage-limit phrasing but not 401 usage-limit phrasing", () => {
    const body = '{"error":{"message":"You\'ve reached your 5-hour usage limit"}}';
    assert.equal(isKimiQuotaExhaustedMessage(`403 ${body}`), true);
    assert.equal(isKimiQuotaExhaustedMessage(`401 ${body}`), false);
    assert.equal(
      isKimiQuotaExhaustedMessage(
        '403 {"error":{"message":"Current subscription does not have access to K3"}}',
      ),
      false,
    );
  });

  it("does not match a plain transient 429 rate limit", () => {
    assert.equal(isKimiQuotaExhaustedMessage('429 {"error":{"type":"rate_limit_error"}}'), false);
  });

  it("does not match the quota code without a 429/403 status", () => {
    assert.equal(isKimiQuotaExhaustedMessage("exceeded_current_quota_error"), false);
  });

  it("matches plain-text 429 quota codes", () => {
    assert.equal(
      isKimiQuotaExhaustedMessage("429 exceeded_current_quota_error: quota exhausted"),
      true,
    );
  });

  it("rewrites quota errors into actionable guidance", () => {
    const raw =
      '429 {"error":{"message":"You have exceeded your current quota","type":"exceeded_current_quota_error"}}';
    const improved = improveKimiErrorMessage(raw);
    assert.match(improved, /hard quota limit/);
    assert.match(improved, /magpie quota/);
    assert.match(improved, new RegExp(`Original error: ${raw.slice(0, 20)}`));
  });

  it("leaves unrelated errors untouched", () => {
    const raw = "500 internal server error";
    assert.equal(improveKimiErrorMessage(raw), raw);
  });
});

describe("Kimi context overflow 401 classification", () => {
  it("matches flattened 401 model-window errors and excludes them from auth errors", () => {
    const samples = [
      '401 {"error":{"message":"k3-256k supports only 256K context"}}',
      '401: {"error":{"type":"invalid_request_error","message":"k3-256k supports only 256k context."}}',
      "401 k3-256k supports only 256K context",
    ];
    for (const raw of samples) {
      assert.equal(isKimiContextOverflowMessage(raw), true);
      assert.equal(isKimiAuthErrorMessage(raw), false);
      assert.match(improveKimiErrorMessage(raw), /not an authentication failure/);
    }
  });

  it("keeps upgrade prompts, membership errors, and non-401 statuses out of overflow", () => {
    const withUpgrade =
      '401 {"error":{"message":"k3-256k supports only 256K context. Upgrade your plan to continue."}}';
    assert.equal(isKimiContextOverflowMessage(withUpgrade), false);
    assert.equal(isKimiAuthErrorMessage(withUpgrade), true);

    const membership =
      '401 {"error":{"message":"Current plan supports only kimi-k3 up to 256K context"}}';
    assert.equal(isKimiContextOverflowMessage(membership), false);
    assert.equal(isKimiAuthErrorMessage(membership), false);

    assert.equal(
      isKimiContextOverflowMessage(
        '403 {"error":{"message":"k3-256k supports only 256K context"}}',
      ),
      false,
    );
  });
});
