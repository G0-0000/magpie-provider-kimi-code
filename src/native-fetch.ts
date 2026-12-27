// Native Magpie auth/loader glue for Kimi Code.
// Zero Pi dependencies: Magpie's client lock + the Pi-free core modules drive
// token renewal, payload shaping, media upload, and stream/error wrapping.

import { PROVIDER_ID, getApiProtocol, type KimiApiProtocol, type KimiRegion } from "./constants.ts";
import {
  resolveKimiAccountRegion,
  resolveKimiNativeBaseUrl,
  type KimiNativeConfig,
} from "./config.ts";
import { asciiHeaderValue, getKimiProviderHeaders } from "./device.ts";
import { isKimiAuthErrorMessage } from "./errors.ts";
import {
  discoverKimiModelMetadata,
  getKimiModelMetadata,
  hasKimiModelMetadata,
  resolveKimiModelConfig,
  withWindowCappedMaxTokens,
  type KimiModelMetadata,
  type KimiOAuthExtras,
} from "./models-core.ts";
import { KimiLoginRequiredError, refreshSidecarAndPeerRecover } from "./oauth-core.ts";
import { applyKimiPayloadMutations, isRecord, uploadKimiFile, type Uploader } from "./payload.ts";
import type { JsonRecord, KimiResolvedModelConfig, ThinkingLevel } from "./native-types.ts";
import { wrapKimiResponse } from "./stream-shape.ts";

export const KIMI_PLACEHOLDER_API_KEY = "kimi-coding-loader-managed";
export const KIMI_SESSION_HEADER = "x-kimi-session-id";
export const MAGPIE_SIGN_IN_HEADER = "x-magpie-sign-in";

type NodeRequestInit = RequestInit & { duplex?: "half" };

export interface MagpieAuthRecord {
  type?: string;
  access?: string;
  refresh?: string;
  expires?: number;
  key?: string;
  region?: unknown;
  metadata?: Record<string, unknown>;
  extras?: unknown;
  accountId?: string;
  [key: string]: unknown;
}

export interface MagpieAuthClient {
  auth?: {
    set?: (opts: { path: { id: string }; body: Record<string, unknown> }) => Promise<unknown>;
    lock?: <T>(
      opts: { path: { id: string } },
      fn: (stored: MagpieAuthRecord | undefined) => Promise<T> | T,
    ) => Promise<T>;
  };
}

export interface KimiNativeRuntime {
  client?: MagpieAuthClient;
  config: KimiNativeConfig;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface SignInExpiredError extends Error {
  signIn: "expired";
}

export function isSignInExpiredError(error: unknown): error is SignInExpiredError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { signIn?: unknown }).signIn === "expired"
  );
}

export function toSignInExpiredError(error: unknown): SignInExpiredError {
  const message = error instanceof Error ? error.message : String(error);
  return Object.assign(new Error(message), { signIn: "expired" as const });
}

function hasOptionalType(
  record: Record<string, unknown>,
  key: string,
  check: (value: unknown) => boolean,
): boolean {
  return record[key] === undefined || check(record[key]);
}

function isKimiModelMetadataRecord(value: unknown): value is KimiModelMetadata {
  if (!isRecord(value)) return false;
  return (
    hasOptionalType(value, "wireModelId", (v) => typeof v === "string") &&
    hasOptionalType(value, "modelDisplay", (v) => typeof v === "string") &&
    hasOptionalType(value, "contextLength", (v) => typeof v === "number" && Number.isFinite(v)) &&
    hasOptionalType(value, "supportsReasoning", (v) => typeof v === "boolean") &&
    hasOptionalType(value, "supportsImageIn", (v) => typeof v === "boolean") &&
    hasOptionalType(value, "supportsVideoIn", (v) => typeof v === "boolean") &&
    hasOptionalType(
      value,
      "supportsThinkingType",
      (v) => v === "only" || v === "no" || v === "both",
    ) &&
    hasOptionalType(
      value,
      "protocol",
      (v) => v === "openai" || v === "anthropic" || v === "responses",
    ) &&
    hasOptionalType(
      value,
      "supportEfforts",
      (v) => Array.isArray(v) && v.every((item) => typeof item === "string"),
    ) &&
    hasOptionalType(value, "defaultEffort", (v) => typeof v === "string")
  );
}

/** Validate untrusted `auth.extras` JSON against the core `KimiOAuthExtras` shape. */
export function isKimiExtras(value: unknown): value is KimiOAuthExtras {
  if (!isRecord(value)) return false;
  if (
    value.modelCatalog !== undefined &&
    (!isRecord(value.modelCatalog) ||
      !Object.values(value.modelCatalog).every(isKimiModelMetadataRecord))
  ) {
    return false;
  }
  if (
    value.modelCatalogVersion !== undefined &&
    (typeof value.modelCatalogVersion !== "number" || !Number.isFinite(value.modelCatalogVersion))
  ) {
    return false;
  }
  return isKimiModelMetadataRecord(value);
}

export function getKimiAuthExtras(auth: MagpieAuthRecord): KimiOAuthExtras {
  return isKimiExtras(auth.extras) ? auth.extras : {};
}

/** Kimi identity headers plus plugin `customHeaders` options (options win). */
export function getKimiNativeHeaders(
  config: KimiNativeConfig,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const custom: Record<string, string> = {};
  for (const [name, value] of Object.entries(config.customHeaders)) {
    custom[name] = asciiHeaderValue(value);
  }
  return { ...getKimiProviderHeaders(env), ...custom };
}

export async function saveKimiAccountAuth(
  runtime: KimiNativeRuntime,
  body: MagpieAuthRecord,
): Promise<void> {
  const set = runtime.client?.auth?.set;
  if (typeof set !== "function") return;
  await set.call(runtime.client?.auth, { path: { id: PROVIDER_ID }, body });
}

/**
 * Renew an OAuth account's tokens under Magpie's cross-process renewal lock
 * (reentrant when Magpie itself called `auth.refresh`), then through the
 * `~/.kimi-code` sidecar lock so the official CLI and plugin never spend the
 * same rotating refresh token twice.
 *
 * Returns `null` for non-OAuth / refresh-token-less records, and throws an
 * error carrying `signIn: "expired"` when Kimi permanently rejects the login.
 */
export async function refreshKimiAccountTokens(
  runtime: KimiNativeRuntime,
  auth: MagpieAuthRecord,
  options: { signal?: AbortSignal; persist?: boolean; discoverModels?: boolean } = {},
): Promise<{
  access: string;
  refresh: string;
  expires: number;
  extras?: KimiOAuthExtras;
} | null> {
  const { config, env = process.env } = runtime;
  const persist = options.persist ?? true;
  if (auth.type !== "oauth" || typeof auth.refresh !== "string" || !auth.refresh) {
    return null;
  }
  const initialAuth = auth;

  const runLocked = async (
    stored: MagpieAuthRecord | undefined,
  ): Promise<{
    access: string;
    refresh: string;
    expires: number;
    extras?: KimiOAuthExtras;
  }> => {
    const current =
      stored && stored.type === "oauth" && typeof stored.refresh === "string"
        ? stored
        : initialAuth;
    if (typeof current.refresh !== "string" || !current.refresh) {
      throw new KimiLoginRequiredError();
    }
    const region: KimiRegion = resolveKimiAccountRegion(current, config, env);
    const extras = isKimiExtras(current.extras) ? current.extras : undefined;

    // A peer renewed and saved this account while we waited for the lock:
    // adopt its fresh access token rather than spending the rotated token.
    if (
      current.refresh !== initialAuth.refresh &&
      typeof current.access === "string" &&
      current.access &&
      (typeof current.expires !== "number" || current.expires > Date.now())
    ) {
      return {
        access: current.access,
        refresh: current.refresh,
        expires: typeof current.expires === "number" ? current.expires : 0,
        ...(extras ? { extras } : {}),
      };
    }

    const refreshed = await refreshSidecarAndPeerRecover(
      {
        access: typeof current.access === "string" ? current.access : "",
        refresh: current.refresh,
        expires: typeof current.expires === "number" ? current.expires : 0,
      },
      {
        region,
        env,
        signal: options.signal,
        // Callers that already retry /models (provider.models) or never use
        // model metadata (auth.usage) skip the otherwise duplicate discovery.
        discoverExtras:
          options.discoverModels === false
            ? async (): Promise<KimiOAuthExtras> => extras ?? {}
            : (accessToken) =>
                discoverKimiModelMetadata(accessToken, {
                  region,
                  protocol: config.protocol,
                  baseUrl: resolveKimiNativeBaseUrl(config.protocol, region, env),
                  env,
                  signal: options.signal,
                  headers: getKimiNativeHeaders(config, env),
                }),
      },
    );
    if (!refreshed) {
      throw new Error("Kimi Code token refresh returned no credentials.");
    }
    if (persist) {
      await saveKimiAccountAuth(runtime, {
        ...initialAuth,
        ...current,
        type: "oauth",
        access: refreshed.access,
        refresh: refreshed.refresh,
        expires: refreshed.expires,
        region,
        ...(hasKimiModelMetadata(refreshed.extras) ? { extras: refreshed.extras } : {}),
      });
    }
    return refreshed;
  };

  try {
    const authClient = runtime.client?.auth;
    if (typeof authClient?.lock === "function") {
      let ran = false;
      const result = await authClient.lock({ path: { id: PROVIDER_ID } }, async (stored) => {
        ran = true;
        return runLocked(stored);
      });
      if (ran) return result;
      // Older Magpie hosts answer client.auth.lock with a stub that never
      // invokes the callback; fall back to the sidecar-locked refresh.
    }
    return await runLocked(undefined);
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    if (error instanceof KimiLoginRequiredError) throw toSignInExpiredError(error);
    throw error;
  }
}

async function readBodyText(body: unknown): Promise<string | undefined> {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  }
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Blob) return body.text();
  if (body instanceof ReadableStream) return new Response(body).text();
  return undefined;
}

function parseJsonRecord(text: string): JsonRecord | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as JsonRecord;
    }
  } catch {
    // Non-JSON body: forward untouched.
  }
  return undefined;
}

function readNumericField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Recover the caller's reasoning variant and explicit output-token cap from
 * an SDK-built request body before Kimi's payload mutations rewrite them.
 * Caps equal to the window-tracked `model.limit.output` seeded by the AI SDK
 * are not treated as explicit user caps (preserving the #4091 omit policy).
 */
export function extractKimiRequestContext(
  payload: JsonRecord,
  api: KimiApiProtocol,
  modelConfig: KimiResolvedModelConfig,
): { reasoning?: ThinkingLevel; requestMaxTokens?: number } {
  const reasoningField = isRecord(payload.reasoning) ? payload.reasoning : undefined;
  const outputConfigField = isRecord(payload.output_config) ? payload.output_config : undefined;
  const thinkingField = isRecord(payload.thinking) ? payload.thinking : undefined;
  const rawEffort =
    (typeof reasoningField?.effort === "string" && reasoningField.effort) ||
    (typeof payload.reasoning_effort === "string" && payload.reasoning_effort) ||
    (typeof outputConfigField?.effort === "string" && outputConfigField.effort) ||
    (typeof thinkingField?.effort === "string" && thinkingField.effort) ||
    undefined;

  let reasoning: ThinkingLevel | undefined;
  if (thinkingField?.type === "disabled" || rawEffort === "none" || rawEffort === "off") {
    reasoning = "off";
  } else if (rawEffort && Object.hasOwn(modelConfig.reasoningMap, rawEffort)) {
    reasoning = rawEffort as ThinkingLevel;
  }
  // When the caller sent no variant, leave `reasoning` undefined: payload.ts
  // owns `defaultEffort` fallback and the `supportsThinkingType: "only"` rule.

  const primaryCapKey =
    api === "anthropic-messages"
      ? "max_tokens"
      : api === "openai-responses"
        ? "max_output_tokens"
        : "max_completion_tokens";
  const rawCap =
    readNumericField(payload[primaryCapKey]) ??
    readNumericField(payload.max_completion_tokens) ??
    readNumericField(payload.max_tokens);
  const windowTrackedCap = withWindowCappedMaxTokens(modelConfig).maxTokens;
  const isWindowSeeded = rawCap !== undefined && rawCap === windowTrackedCap;
  const requestMaxTokens =
    rawCap !== undefined && rawCap > 0 && !isWindowSeeded ? rawCap : undefined;

  return {
    ...(reasoning ? { reasoning } : {}),
    ...(requestMaxTokens !== undefined ? { requestMaxTokens } : {}),
  };
}

function copyRequestInit(
  input: RequestInfo | URL,
  init?: RequestInit,
): {
  url: string;
  method: string;
  signal?: AbortSignal;
  headers: Headers;
  baseInit: RequestInit;
  rawBody?: BodyInit;
} {
  const isRequest = input instanceof Request;
  const url = isRequest ? input.url : input instanceof URL ? input.href : input;
  const method = (init?.method ?? (isRequest ? input.method : "POST")).toUpperCase();
  const signal = init?.signal ?? (isRequest ? input.signal : undefined) ?? undefined;
  const headers = new Headers(isRequest ? input.headers : undefined);
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  }
  const baseInit: RequestInit = {};
  if (isRequest) {
    if (input.redirect) baseInit.redirect = input.redirect;
    if (input.credentials) baseInit.credentials = input.credentials;
    if (input.cache) baseInit.cache = input.cache;
    if (input.integrity) baseInit.integrity = input.integrity;
    if (typeof input.keepalive === "boolean") baseInit.keepalive = input.keepalive;
    if (input.referrer) baseInit.referrer = input.referrer;
    if (input.referrerPolicy) baseInit.referrerPolicy = input.referrerPolicy;
    const duplex = (input as Request & { duplex?: "half" }).duplex;
    if (duplex) (baseInit as NodeRequestInit).duplex = duplex;
  } else if (init) {
    for (const key of [
      "redirect",
      "credentials",
      "cache",
      "integrity",
      "keepalive",
      "referrer",
      "referrerPolicy",
    ] as const) {
      const value = init[key];
      if (value !== undefined) (baseInit as Record<string, unknown>)[key] = value;
    }
    const duplex = (init as NodeRequestInit).duplex;
    if (duplex !== undefined) (baseInit as NodeRequestInit).duplex = duplex;
  }
  const rawBody =
    init?.body ??
    (isRequest && method !== "GET" && method !== "HEAD" && input.body !== null
      ? input.body
      : undefined);
  return { url, method, signal, headers, baseInit, ...(rawBody !== undefined ? { rawBody } : {}) };
}

function markSignIn(
  response: Response,
  signIn: "expired" | "kept" | "renewed",
  body?: BodyInit | null,
): Response {
  const headers = new Headers(response.headers);
  headers.set(MAGPIE_SIGN_IN_HEADER, signIn);
  return new Response(body === undefined ? response.body : body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Build Magpie's auth loader result. The real credential is never placed in
 * `apiKey` (Magpie's gateway substitutes that value for user `{{api_key}}`
 * templates); `fetch` injects the Bearer token, applies Kimi payload
 * mutations once, and performs at most one classified 401 refresh retry.
 */
export async function createKimiLoader(
  runtime: KimiNativeRuntime,
  getAuth: () => Promise<MagpieAuthRecord | undefined>,
): Promise<Record<string, unknown>> {
  const auth = await getAuth();
  if (!auth) return {};
  const hasCredential =
    auth.type === "api"
      ? typeof auth.key === "string" && auth.key.length > 0
      : (typeof auth.access === "string" && auth.access.length > 0) ||
        (typeof auth.refresh === "string" && auth.refresh.length > 0);
  if (!hasCredential) return {};

  const { config, env = process.env } = runtime;
  const fetchImpl = runtime.fetch ?? globalThis.fetch;
  const region = resolveKimiAccountRegion(auth, config, env);
  const baseURL = resolveKimiNativeBaseUrl(config.protocol, region, env);
  const headers = getKimiNativeHeaders(config, env);
  const api = getApiProtocol(config.protocol);

  // Updated in place after an upload-driven or 401-driven token refresh.
  let currentAuth = auth;

  // Refresh-time discovery failures (network/timeout/URL gate) yield
  // `extras: {}` — never let that empty object wipe cached model metadata.
  // Only a refreshed extras set that actually carries discovery metadata
  // replaces the cached one.
  const adoptRefreshedAuth = (refreshed: {
    access: string;
    refresh: string;
    expires: number;
    extras?: KimiOAuthExtras;
  }): void => {
    const keepCachedExtras =
      currentAuth.extras !== undefined && !hasKimiModelMetadata(refreshed.extras ?? {});
    currentAuth = {
      ...currentAuth,
      ...refreshed,
      ...(keepCachedExtras ? { extras: currentAuth.extras } : {}),
    };
  };

  const getBearer = (): string | undefined => {
    if (currentAuth.type === "api") {
      return typeof currentAuth.key === "string" && currentAuth.key.trim()
        ? currentAuth.key.trim()
        : undefined;
    }
    return typeof currentAuth.access === "string" && currentAuth.access.trim()
      ? currentAuth.access.trim()
      : undefined;
  };

  const nativeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = copyRequestInit(input, init);
    const sessionId = request.headers.get(KIMI_SESSION_HEADER)?.trim() || undefined;
    const rawText = request.rawBody !== undefined ? await readBodyText(request.rawBody) : undefined;

    // Buffer the (mutated) body once so a 401 retry never replays a consumed
    // stream and never applies payload mutations twice.
    let body = rawText;
    const payload = rawText ? parseJsonRecord(rawText) : undefined;
    if (payload) {
      const modelId = typeof payload.model === "string" ? payload.model : undefined;
      const extras = getKimiAuthExtras(currentAuth);
      const modelConfig = withWindowCappedMaxTokens(
        resolveKimiModelConfig(config.model, modelId ? getKimiModelMetadata(extras, modelId) : {}),
      );
      const { reasoning, requestMaxTokens } = extractKimiRequestContext(payload, api, modelConfig);
      const uploadToken = getBearer();
      const upload: Uploader | undefined = uploadToken
        ? (mimeType, data) =>
            uploadKimiFile(uploadToken, mimeType, data, config.uploads.thresholdBytes, {
              fetch: fetchImpl,
              baseUrl: baseURL,
              env,
              headers,
              refreshAccessToken: async () => {
                const refreshed = await refreshKimiAccountTokens(runtime, currentAuth, {
                  signal: request.signal,
                });
                if (refreshed) adoptRefreshedAuth(refreshed);
                return refreshed?.access ?? null;
              },
            })
        : undefined;
      await applyKimiPayloadMutations(payload, {
        api,
        upload,
        uploadCacheScope: uploadToken ? `${baseURL}:${uploadToken}` : undefined,
        cacheKey: sessionId,
        cacheRetention: config.cacheRetention,
        reasoning,
        requestMaxTokens,
        modelConfig,
      });
      body = JSON.stringify(payload);
    }

    const send = (bearer: string): Promise<Response> => {
      const attemptHeaders = new Headers(request.headers);
      for (const key of attemptHeaders.keys()) {
        if (key.startsWith("x-magpie-")) attemptHeaders.delete(key);
      }
      attemptHeaders.delete("x-api-key");
      attemptHeaders.delete(KIMI_SESSION_HEADER);
      attemptHeaders.delete("content-length");
      attemptHeaders.delete("host");
      // Re-apply Kimi identity and configured custom headers on the wire:
      // Magpie's fetchAs merges incoming params.headers after loader.headers
      // (host-bfbd4c02bbd9.js:4671-4672), which can overwrite User-Agent with
      // the gateway's own value (e.g. `magpie/0.1.6801`).
      for (const [key, value] of Object.entries(headers)) {
        attemptHeaders.set(key, value);
      }
      attemptHeaders.set("authorization", `Bearer ${bearer}`);
      if (body !== undefined && !attemptHeaders.has("content-type")) {
        attemptHeaders.set("content-type", "application/json");
      }
      const attemptInit: RequestInit = {
        ...request.baseInit,
        method: request.method,
        headers: attemptHeaders,
        ...(request.signal ? { signal: request.signal } : {}),
      };
      if (body !== undefined && request.method !== "GET" && request.method !== "HEAD") {
        attemptInit.body = body;
      }
      return fetchImpl(request.url, attemptInit);
    };

    let bearer = getBearer();
    if (!bearer && currentAuth.type === "oauth" && currentAuth.refresh) {
      const refreshed = await refreshKimiAccountTokens(runtime, currentAuth, {
        signal: request.signal,
      });
      if (refreshed) {
        adoptRefreshedAuth(refreshed);
        bearer = refreshed.access;
      }
    }
    if (!bearer) {
      throw toSignInExpiredError(
        new Error("Kimi Code is not signed in. Run `magpie plugin login kimi-coding`."),
      );
    }

    let response = await send(bearer);
    if (response.status === 401) {
      // Reading the 401 body consumes and locks the original stream; any path
      // that does not replace `response` must wrap a fresh body stream.
      const errorBody = await response.text().catch(() => "");
      const rebuildError = (
        target: Response,
        bodyText: string,
        signIn?: "expired" | "kept" | "renewed",
      ): Response => {
        const rebuilt = new Response(bodyText, {
          status: target.status,
          statusText: target.statusText,
          headers: target.headers,
        });
        return signIn ? markSignIn(rebuilt, signIn) : rebuilt;
      };
      // Non-auth 401s (model context overflow #7269, membership permission)
      // must not trigger OAuth refresh or let Magpie treat them as a login lapse.
      if (!isKimiAuthErrorMessage(`${response.status} ${errorBody}`)) {
        return wrapKimiResponse(rebuildError(response, errorBody, "kept"));
      }
      if (currentAuth.type === "oauth" && currentAuth.refresh) {
        try {
          const refreshed = await refreshKimiAccountTokens(runtime, currentAuth, {
            signal: request.signal,
          });
          if (refreshed) {
            adoptRefreshedAuth(refreshed);
            response = await send(refreshed.access);
            if (response.status === 401) {
              const retryBody = await response.text().catch(() => "");
              const retrySignIn = isKimiAuthErrorMessage(`${response.status} ${retryBody}`)
                ? "expired"
                : "kept";
              return wrapKimiResponse(rebuildError(response, retryBody, retrySignIn));
            }
            return wrapKimiResponse(markSignIn(response, "renewed"));
          }
          response = rebuildError(response, errorBody);
        } catch (error) {
          if (request.signal?.aborted) throw request.signal.reason;
          if (isSignInExpiredError(error)) {
            return wrapKimiResponse(rebuildError(response, errorBody, "expired"));
          }
          runtime.log?.(
            "warn",
            `Kimi token refresh after 401 failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          response = rebuildError(response, errorBody);
        }
      } else {
        response = rebuildError(response, errorBody);
      }
    }
    return wrapKimiResponse(response);
  };

  return {
    baseURL,
    apiKey: KIMI_PLACEHOLDER_API_KEY,
    headers,
    fetch: nativeFetch,
  };
}
