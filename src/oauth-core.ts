// Pi-runtime-independent OAuth core: RFC 8628 device flow, refresh with
// retry/backoff, Kimi Code CLI credential reuse + region probing, and
// proper-lockfile sidecar coordination with peer rotation recovery.
//
// This module never imports Pi or Magpie runtime modules. Host-owned account
// storage (Pi auth.json today, Magpie client.auth.lock / plugin-auth.json in
// the glue slice) lives outside this file; the shared ~/.kimi-code sidecar
// lock stays here because the official Kimi Code CLI writes the same file.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";

import { lock as acquireFileLock } from "proper-lockfile";

import {
  CLIENT_ID,
  ENV_KIMI_CODE_PROTOCOL,
  KIMI_REGION_PROFILES,
  RETRYABLE_REFRESH_STATUSES,
  type KimiRegion,
  currentKimiRegion,
  getBaseUrl,
  getDefaultBaseUrl,
  getOAuthHost,
  normalizeKimiBaseV1,
} from "./constants.ts";
import { getCommonHeaders } from "./device.ts";
import { type KimiOAuthExtras, discoverKimiModelMetadata } from "./models-core.ts";

// =============================================================================
// Shared types + errors
// =============================================================================

export interface DeviceAuthorization {
  user_code: string;
  device_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
  token_type: string;
}

export interface KimiCliCredentialsFile {
  access_token?: string;
  refresh_token?: string;
  /** Unix seconds (upstream CLI convention). */
  expires_at?: number;
  scope?: string;
  token_type?: string;
  expires_in?: number;
}

export interface KimiTokenSet {
  access: string;
  refresh: string;
  /** Expiry in Unix milliseconds. */
  expires: number;
}

export interface KimiAuthResult extends KimiTokenSet {
  extras: KimiOAuthExtras;
}

export interface DeviceAuthorizationPrompt {
  url: string;
  userCode: string;
  instructions: string;
  expiresIn: number;
  interval: number;
}

export interface DeviceRequestOptions {
  env?: NodeJS.ProcessEnv;
  /** Per-account region. Explicit env host/base overrides still win. */
  region?: KimiRegion;
  signal?: AbortSignal;
}

export interface PollDeviceAuthorizationOptions extends DeviceRequestOptions {
  onProgress?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface AuthorizeDeviceFlowOptions extends DeviceRequestOptions {
  onAuthUrl: (info: DeviceAuthorizationPrompt) => void;
  onProgress?: (message: string) => void;
  discoverExtras?: (accessToken: string) => Promise<KimiOAuthExtras>;
  sleep?: (ms: number) => Promise<void>;
}

export interface RefreshAccessTokenOptions {
  maxRetries?: number;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  region?: KimiRegion;
}

export interface ReuseKimiCliCredentialsOptions extends RefreshAccessTokenOptions {
  onProgress?: (message: string) => void;
  discoverExtras?: (accessToken: string) => Promise<KimiOAuthExtras>;
}

export interface RefreshSidecarOptions extends RefreshAccessTokenOptions {
  discoverExtras?: (accessToken: string) => Promise<KimiOAuthExtras>;
  /**
   * Optional gate run before persisting (or adopting) a token. Returning false
   * aborts the write and resolves the flow to null (used by CLI reuse to keep
   * cross-region tokens out of the shared CLI credential file).
   */
  validateBeforeStore?: (accessToken: string) => Promise<boolean>;
}

export interface RegionProbeOptions {
  env?: NodeJS.ProcessEnv;
  region?: KimiRegion;
  signal?: AbortSignal;
}

export interface SharedFileLockOptions {
  maxRetries: number;
  stale: number;
  minTimeout: number;
  maxTimeout: number;
}

export interface LockedKimiCodeCredentials {
  credential: KimiCliCredentialsFile | null;
  store(access: string, refresh: string, expiresMs: number): void;
  release(): Promise<void>;
}

export const KIMI_LOGIN_REQUIRED_MESSAGE =
  "Kimi Code authorization is no longer valid. Sign in again with /login kimi-coding.";

export class KimiLoginRequiredError extends Error {
  constructor() {
    super(KIMI_LOGIN_REQUIRED_MESSAGE);
    this.name = "KimiLoginRequiredError";
  }
}

type DiscoverExtras = (accessToken: string) => Promise<KimiOAuthExtras>;

const defaultDiscoverExtras: DiscoverExtras = (accessToken) =>
  discoverKimiModelMetadata(accessToken);

// =============================================================================
// Endpoint resolution + abortable sleep
// =============================================================================

// Explicit env overrides always win (constants.ts contract); an explicit
// per-account region comes next so concurrent Magpie accounts in different
// regions never race on a module-level override; otherwise fall back to the
// legacy module-level region resolution.
export function resolveKimiOAuthHost(
  env: NodeJS.ProcessEnv = process.env,
  region?: KimiRegion,
): string {
  if (env === process.env && region === undefined) return getOAuthHost();
  const explicit = env.KIMI_CODE_OAUTH_HOST || env.KIMI_OAUTH_HOST;
  if (explicit?.trim()) return explicit.trim();
  return KIMI_REGION_PROFILES[region ?? currentKimiRegion()].oauthHost;
}

export function resolveKimiApiBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  region?: KimiRegion,
): string {
  if (env === process.env && region === undefined) return getBaseUrl();
  const explicit = env.KIMI_CODE_BASE_URL || env.KIMI_BASE_URL;
  if (explicit?.trim()) return explicit.trim();
  return getDefaultBaseUrl(ENV_KIMI_CODE_PROTOCOL, region ?? currentKimiRegion());
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal.reason);
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// =============================================================================
// Sidecar lock + Kimi Code CLI credential file IO
// =============================================================================

export async function acquireSharedFileLock(
  path: string,
  signal: AbortSignal | undefined,
  options: SharedFileLockOptions,
): Promise<() => Promise<void>> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await acquireFileLock(path, {
        realpath: false,
        stale: options.stale,
        // Retry via the outer abortable sleep below. proper-lockfile's own
        // retry loop is not signal-aware and would otherwise ignore an abort
        // for the full configured retry window.
        retries: 0,
      });
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code)
          : undefined;
      if (code !== "ELOCKED" || attempt >= options.maxRetries) throw error;
      const baseDelay = Math.min(options.minTimeout * 2 ** attempt, options.maxTimeout);
      await sleep(baseDelay * (1 + Math.random()), signal);
    }
  }
}

function getKimiCodeHome(env: NodeJS.ProcessEnv): string {
  return env.KIMI_CODE_HOME || join(os.homedir(), ".kimi-code");
}

export async function acquireKimiCodeRefreshLock(
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<() => Promise<void>> {
  const env = options.env ?? process.env;
  if (process.platform === "win32" || env.KIMI_DISABLE_OAUTH_LOCK === "1") {
    return async () => {};
  }
  const target = join(getKimiCodeHome(env), "oauth", "kimi-code");
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(target, "", { encoding: "utf-8", flag: "a" });
  return acquireSharedFileLock(target, options.signal, {
    maxRetries: 120,
    stale: 5_000,
    minTimeout: 500,
    maxTimeout: 1_000,
  });
}

export function getKimiCodeCredentialPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getKimiCodeHome(env), "credentials", "kimi-code.json");
}

export function getKimiCredentialPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const shareDir = env.KIMI_SHARE_DIR || join(os.homedir(), ".kimi");
  return [getKimiCodeCredentialPath(env), join(shareDir, "credentials", "kimi-code.json")];
}

export function readKimiCliCredentials(
  env: NodeJS.ProcessEnv = process.env,
): KimiCliCredentialsFile | null {
  for (const path of getKimiCredentialPaths(env)) {
    try {
      if (!existsSync(path)) continue;
      const data = JSON.parse(readFileSync(path, "utf-8")) as KimiCliCredentialsFile;
      if (!data.access_token || !data.refresh_token) continue;
      return data;
    } catch {
      continue;
    }
  }
  return null;
}

export function writeKimiCodeCredentials(
  access: string,
  refresh: string,
  expiresMs: number,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const path = getKimiCodeCredentialPath(env);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const data: KimiCliCredentialsFile = {
    access_token: access,
    refresh_token: refresh,
    expires_at: Math.floor(expiresMs / 1000),
    scope: "",
    token_type: "Bearer",
    expires_in: Math.max(0, Math.floor((expiresMs - Date.now()) / 1000)),
  };
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
  chmodSync(path, 0o600);
}

export async function lockKimiCodeCredentials(
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<LockedKimiCodeCredentials> {
  const env = options.env ?? process.env;
  const release = await acquireKimiCodeRefreshLock({ signal: options.signal, env });
  const credential = readKimiCliCredentials(env);
  return {
    credential,
    store(access, refresh, expiresMs) {
      writeKimiCodeCredentials(access, refresh, expiresMs, env);
    },
    release,
  };
}

// =============================================================================
// Device flow + token endpoint
// =============================================================================

export async function requestDeviceAuthorization(
  options: DeviceRequestOptions = {},
): Promise<DeviceAuthorization> {
  const response = await fetch(
    `${resolveKimiOAuthHost(options.env, options.region)}/api/oauth/device_authorization`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        ...getCommonHeaders(),
      },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
      }),
      signal: options.signal,
    },
  );

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Device authorization failed: ${response.status} ${text}`);
  }

  const data = (await response.json()) as {
    user_code?: string;
    device_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
  };

  const verificationUrl = data.verification_uri_complete || data.verification_uri;
  if (!data.user_code || !data.device_code || !verificationUrl) {
    throw new Error("Invalid device authorization response");
  }

  // Guard against a malicious or buggy server handing us a non-web URL
  // (file:, custom scheme, ...) that the OS URL handler would happily open.
  // Mirrors pi 1.5.0's check for the built-in OAuth providers.
  for (const url of [data.verification_uri, verificationUrl]) {
    if (!url) continue;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("Device authorization returned an invalid verification URL");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(
        `Device authorization returned a non-web verification URL (${parsed.protocol})`,
      );
    }
  }

  return {
    user_code: data.user_code,
    device_code: data.device_code,
    verification_uri: data.verification_uri || verificationUrl,
    verification_uri_complete: verificationUrl,
    expires_in: data.expires_in || 1800,
    interval: data.interval || 5,
  };
}

export async function requestDeviceToken(
  auth: DeviceAuthorization,
  options: DeviceRequestOptions = {},
): Promise<TokenResponse | "slow_down" | null> {
  const response = await fetch(
    `${resolveKimiOAuthHost(options.env, options.region)}/api/oauth/token`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        ...getCommonHeaders(),
      },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        device_code: auth.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
      signal: options.signal,
    },
  );

  if (response.status === 200) {
    const data = (await response.json()) as TokenResponse;
    if (data.access_token && data.refresh_token) {
      return data;
    }
    throw new Error("Token response missing required fields");
  }

  if (response.status === 400) {
    const data = (await response.json()) as { error?: string; error_description?: string };
    if (data.error === "authorization_pending") {
      return null;
    }
    if (data.error === "slow_down") {
      return "slow_down";
    }
    if (data.error === "expired_token") {
      throw new Error("expired_token");
    }
    throw new Error(`Token request failed: ${data.error_description || data.error || "unknown"}`);
  }

  const text = await response.text().catch(() => "");
  throw new Error(`Token request failed: ${response.status} ${text}`);
}

export async function pollDeviceAuthorization(
  auth: DeviceAuthorization,
  options: PollDeviceAuthorizationOptions = {},
): Promise<TokenResponse> {
  const wait = options.sleep ?? ((ms: number) => sleep(ms, options.signal));
  let interval = Math.max(auth.interval, 1) * 1000;
  const expiresAt = Date.now() + auth.expires_in * 1000;
  let printedWaiting = false;

  while (Date.now() < expiresAt) {
    options.signal?.throwIfAborted();
    const result = await requestDeviceToken(auth, options);
    if (result === "slow_down") {
      interval += 5000;
    } else if (result) {
      return result;
    }

    if (!printedWaiting) {
      options.onProgress?.("Waiting for authorization...");
      printedWaiting = true;
    }

    options.signal?.throwIfAborted();
    await wait(interval);
  }

  throw new Error("expired_token");
}

export async function authorizeDeviceFlow(
  options: AuthorizeDeviceFlowOptions,
): Promise<KimiAuthResult> {
  const discoverExtras = options.discoverExtras ?? defaultDiscoverExtras;

  // Keep trying until we get a token (handles expired device codes).
  while (true) {
    options.signal?.throwIfAborted();
    const auth = await requestDeviceAuthorization(options);

    options.onAuthUrl({
      url: auth.verification_uri_complete,
      userCode: auth.user_code,
      instructions: `Please visit the URL to authorize. Your code: ${auth.user_code}`,
      expiresIn: auth.expires_in,
      interval: auth.interval,
    });

    let token: TokenResponse;
    try {
      token = await pollDeviceAuthorization(auth, options);
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      if (error instanceof Error && error.message === "expired_token") {
        options.onProgress?.("Device code expired, restarting...");
        continue;
      }
      throw error;
    }

    const expiresMs = Date.now() + token.expires_in * 1000;
    const locked = await lockKimiCodeCredentials({ signal: options.signal, env: options.env });
    try {
      locked.store(token.access_token, token.refresh_token, expiresMs);
    } finally {
      await locked.release().catch(() => {});
    }
    const extras = await discoverExtras(token.access_token);
    return {
      access: token.access_token,
      refresh: token.refresh_token,
      expires: expiresMs,
      extras,
    };
  }
}

// =============================================================================
// Token refresh with retry/backoff
// =============================================================================

export async function refreshWithRetry(
  refreshToken: string,
  options: RefreshAccessTokenOptions = {},
): Promise<TokenResponse> {
  const env = options.env ?? process.env;
  const maxRetries = options.maxRetries ?? 3;
  const wait = options.sleep ?? ((ms: number) => sleep(ms, options.signal));
  let lastError: unknown;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      options.signal?.throwIfAborted();
      const response = await fetch(`${resolveKimiOAuthHost(env, options.region)}/api/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          ...getCommonHeaders(),
        },
        body: new URLSearchParams({
          client_id: CLIENT_ID,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
        signal: options.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        let errorCode = "";
        try {
          const body = JSON.parse(text) as { error?: unknown };
          if (typeof body.error === "string") errorCode = body.error;
        } catch {
          // Non-JSON OAuth errors are classified by status below.
        }
        if (response.status === 401 || response.status === 403 || errorCode === "invalid_grant") {
          throw new KimiLoginRequiredError();
        }
        if (RETRYABLE_REFRESH_STATUSES.has(response.status)) {
          throw new Error(`Token refresh retryable: ${response.status} ${text}`);
        }
        throw new Error(`Token refresh failed: ${response.status} ${text}`);
      }

      const data = (await response.json()) as TokenResponse;
      if (!data.access_token || !data.refresh_token) {
        throw new Error("Token refresh response missing required fields");
      }

      return data;
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof KimiLoginRequiredError) throw error;
      if (message.startsWith("Token refresh failed:")) throw error;
      if (attempt < maxRetries - 1) {
        await wait(2 ** attempt * 1000);
        continue;
      }
    }
  }

  throw new Error("Token refresh failed after retries.", { cause: lastError });
}

// Backwards-compatible name retained for the extension facade and tests.
export const refreshAccessToken = refreshWithRetry;

// =============================================================================
// CLI credential reuse + region probe + peer rotation recovery
// =============================================================================

// Tokens are region-bound, but the kimi-code CLI credential file does not
// record which OAuth host minted them — so a fresh credential reused across
// regions (a mainland CLI login while the plugin targets global, or vice
// versa) would 401 every request. Probe the target region's managed API before
// reuse. Only an explicit 401 disproves usability: network failures must not
// force an unnecessary re-login.
export async function isKimiCredentialRegionValid(
  accessToken: string,
  regionOrOptions?: KimiRegion | RegionProbeOptions,
): Promise<boolean> {
  const options: RegionProbeOptions =
    typeof regionOrOptions === "string" ? { region: regionOrOptions } : (regionOrOptions ?? {});
  const meUrl = `${normalizeKimiBaseV1(resolveKimiApiBaseUrl(options.env, options.region))}/me`;
  const timeoutSignal = AbortSignal.timeout(5_000);
  const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
  try {
    const response = await fetch(meUrl, {
      headers: { ...getCommonHeaders(), Authorization: `Bearer ${accessToken}` },
      signal,
    });
    return response.status !== 401;
  } catch {
    if (options.signal?.aborted) throw options.signal.reason;
    return true;
  }
}

export async function reuseKimiCliCredentials(
  options: ReuseKimiCliCredentialsOptions = {},
): Promise<KimiAuthResult | null> {
  const env = options.env ?? process.env;
  const discoverExtras = options.discoverExtras ?? defaultDiscoverExtras;
  const data = readKimiCliCredentials(env);
  if (!data) return null;

  const accessToken = data.access_token!;
  const refreshToken = data.refresh_token!;
  const expiresAtMs = typeof data.expires_at === "number" ? data.expires_at * 1000 : 0;
  // 60s safety buffer so we don't hand the host a token that flips to expired
  // between this returning and the first API call.
  const stillFresh = expiresAtMs > Date.now() + 60_000;

  options.onProgress?.("Found existing Kimi credentials, reusing them.");

  if (stillFresh) {
    if (!(await isKimiCredentialRegionValid(accessToken, options))) {
      options.onProgress?.(
        "Existing Kimi credentials are not valid for the configured region, starting a fresh login.",
      );
      return null;
    }
    const extras = await discoverExtras(accessToken);
    return {
      access: accessToken,
      refresh: refreshToken,
      expires: expiresAtMs,
      extras,
    };
  }

  options.onProgress?.("Kimi access token expired, refreshing.");
  try {
    const refreshed = await refreshSidecarAndPeerRecover(
      { access: accessToken, refresh: refreshToken, expires: expiresAtMs },
      {
        ...options,
        // Probe before persisting: a token that fails the region check must
        // not be written into the shared CLI credential file, or a later
        // CLI-side reuse (or the next login) would pick up a token that 401s.
        validateBeforeStore: (candidate) => isKimiCredentialRegionValid(candidate, options),
      },
    );
    if (!refreshed) {
      options.onProgress?.(
        "Refreshed Kimi credentials are not valid for the configured region, starting a fresh login.",
      );
      return null;
    }
    return refreshed;
  } catch {
    if (options.signal?.aborted) throw options.signal.reason;
    options.onProgress?.("Refresh of Kimi token failed, falling back to device flow.");
    return null;
  }
}

export async function loginKimiCodeCore(
  options: AuthorizeDeviceFlowOptions,
): Promise<KimiAuthResult> {
  const reused = await reuseKimiCliCredentials(options);
  if (reused) return reused;
  return authorizeDeviceFlow(options);
}

export async function refreshSidecarAndPeerRecover(
  credentials: KimiTokenSet,
  options: RefreshSidecarOptions = {},
): Promise<KimiAuthResult | null> {
  const env = options.env ?? process.env;
  const discoverExtras = options.discoverExtras ?? defaultDiscoverExtras;
  const kimiLocked = await lockKimiCodeCredentials({ signal: options.signal, env });
  try {
    const initialKimiCred = kimiLocked.credential;
    const initialKimiExpiresMs = (initialKimiCred?.expires_at ?? 0) * 1000;
    const peerHasNewerValidAccess =
      initialKimiCred?.access_token !== undefined &&
      initialKimiCred.access_token !== credentials.access &&
      Date.now() < initialKimiExpiresMs;
    const activeRefreshToken = peerHasNewerValidAccess
      ? initialKimiCred.refresh_token!
      : credentials.refresh;
    const activeAccessToken = peerHasNewerValidAccess
      ? initialKimiCred.access_token!
      : credentials.access;
    if (peerHasNewerValidAccess && initialKimiCred.refresh_token !== credentials.refresh) {
      if (options.validateBeforeStore && !(await options.validateBeforeStore(activeAccessToken))) {
        return null;
      }
      const extras = await discoverExtras(activeAccessToken);
      return {
        access: activeAccessToken,
        refresh: activeRefreshToken,
        expires: initialKimiExpiresMs,
        extras,
      };
    }
    let token: TokenResponse;
    try {
      token = await refreshWithRetry(activeRefreshToken, options);
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      // Lock-disabled platforms (Windows / KIMI_DISABLE_OAUTH_LOCK=1) use
      // storage re-read as the only coordinator. A peer may have rotated the
      // shared sidecar while this process was exchanging the old refresh
      // token; recover from that newer valid credential instead of surfacing
      // the stale-token invalid_grant as a login failure.
      const wait = options.sleep ?? ((ms: number) => sleep(ms, options.signal));
      await wait(100);
      const peerCredential = readKimiCliCredentials(env);
      const peerAccess = peerCredential?.access_token;
      const peerRefresh = peerCredential?.refresh_token;
      const peerExpiresMs = (peerCredential?.expires_at ?? 0) * 1000;
      if (
        peerAccess !== undefined &&
        peerRefresh !== undefined &&
        peerAccess !== credentials.access &&
        Date.now() < peerExpiresMs
      ) {
        if (options.validateBeforeStore && !(await options.validateBeforeStore(peerAccess))) {
          return null;
        }
        const extras = await discoverExtras(peerAccess);
        return {
          access: peerAccess,
          refresh: peerRefresh,
          expires: peerExpiresMs,
          extras,
        };
      }
      throw error;
    }
    const expiresMs = Date.now() + token.expires_in * 1000;
    const kimiCredentialAfterRefresh = readKimiCliCredentials(env);
    const peerAccess = kimiCredentialAfterRefresh?.access_token;
    const peerRefresh = kimiCredentialAfterRefresh?.refresh_token;
    const peerExpiresMs = (kimiCredentialAfterRefresh?.expires_at ?? 0) * 1000;
    const accessToken =
      peerAccess !== undefined && peerAccess !== activeAccessToken && Date.now() < peerExpiresMs
        ? peerAccess
        : token.access_token;
    const refreshToken = accessToken === peerAccess ? peerRefresh! : token.refresh_token;
    const effectiveExpiresMs = accessToken === peerAccess ? peerExpiresMs : expiresMs;
    if (options.validateBeforeStore && !(await options.validateBeforeStore(accessToken))) {
      return null;
    }
    if (accessToken !== peerAccess) {
      kimiLocked.store(accessToken, refreshToken, effectiveExpiresMs);
    }
    const extras = await discoverExtras(accessToken);
    return {
      access: accessToken,
      refresh: refreshToken,
      expires: effectiveExpiresMs,
      extras,
    };
  } finally {
    await kimiLocked.release().catch(() => {});
  }
}

// =============================================================================
// Request auth helpers + stream-level auth error classification
// =============================================================================

export function getKimiApiKey(credentials: KimiTokenSet): string {
  return credentials.access;
}

export function isKimiAuthErrorMessage(message: unknown): boolean {
  const text = String(message ?? "").toLowerCase();
  const isMembershipPermissionError =
    text.includes("current subscription does not have access to k3") ||
    text.includes("current plan supports only kimi-k3 up to 256k context") ||
    text.includes("current subscription does not have access to kimi-for-coding-highspeed");
  if (isMembershipPermissionError) return false;
  return (
    /\b401\b/.test(text) ||
    text.includes("unauthorized") ||
    text.includes("incorrect api key") ||
    text.includes("invalid api key") ||
    // Kimi's production 401 body: "The API Key appears to be invalid or may
    // have expired..." with type "invalid_authentication_error". Neither
    // contains the substrings above, so without these the digit fallback is
    // the only match and vanishes when a transport strips the status prefix.
    text.includes("api key appears to be invalid") ||
    text.includes("invalid_authentication_error")
  );
}
