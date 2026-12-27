// Pi-runtime-independent model discovery and catalog core.
//
// Owns /coding/v1/models discovery (official URL gate, timeout, one 401
// refresh retry), unified + legacy schema parsing, catalog version gating,
// reasoning-effort mapping, wire model id metadata, and the window-cap
// invariant. Never imports Pi runtime modules, Pi auth/config facades, or
// implements the documented-but-unimplemented KIMI_MODEL_NAME override.

import {
  ENV_KIMI_CODE_PROTOCOL,
  type KimiRegion,
  type KimiWireProtocol,
  currentKimiRegion,
  getDefaultBaseUrl,
} from "./constants.ts";
import { getKimiProviderHeaders } from "./device.ts";
import type {
  KimiInputModality,
  KimiModelConfig,
  KimiResolvedModelConfig,
  KimiThinkingLevelMap,
  ModelReasoningMap,
} from "./native-types.ts";

export type {
  KimiInputModality,
  KimiModelConfig,
  KimiResolvedModelConfig,
  KimiThinkingLevelMap,
  ModelReasoningMap,
} from "./native-types.ts";

export interface KimiModelMetadata {
  wireModelId?: string;
  modelDisplay?: string;
  contextLength?: number;
  supportsReasoning?: boolean;
  supportsImageIn?: boolean;
  supportsVideoIn?: boolean;
  supportsThinkingType?: "only" | "no" | "both";
  protocol?: KimiWireProtocol;
  supportEfforts?: string[];
  defaultEffort?: string;
}

export interface KimiOAuthExtras extends KimiModelMetadata {
  modelCatalog?: Record<string, KimiModelMetadata>;
  modelCatalogVersion?: number;
}

// Structural mirror of pi-ai's OAuthCredentials & KimiOAuthExtras.
export type KimiOAuthCredentials = {
  access: string;
  refresh: string;
  expires: number;
  [key: string]: unknown;
} & KimiOAuthExtras;

export const KIMI_CODING_MODEL_ID = "kimi-for-coding";
export const KIMI_CODING_HIGHSPEED_MODEL_ID = "kimi-for-coding-highspeed";
export const KIMI_K3_MODEL_ID = "k3";
export const KIMI_K3_256K_MODEL_ID = "k3-256k";
export const KIMI_K3_1_PRO_MODEL_ID = "k3.1-pro";
export const KIMI_K3_1_PRO_HIGHSPEED_MODEL_ID = "k3.1-pro-highspeed";
export const KIMI_K3_2_FLASH_MODEL_ID = "k3.2-flash";
export const KIMI_MODEL_CATALOG_VERSION = 1;

// K3 and its point releases (k3.1-pro, k3.2-flash, kimi-k3.1-pro, …).
// Matches pi-ai's isKimiK3FamilyId, plus the unprefixed ids /models returns.
export function isKimiK3FamilyModel(modelId: string): boolean {
  return /^(?:kimi-)?k3(?:[.-]|$)/.test(modelId);
}

export const DEFAULT_KIMI_DISCOVERY_TIMEOUT_MS = 2500;

// Mirrors DEFAULT_KIMI_CODE_CONFIG.model.maxTokens in config.ts.
export const DEFAULT_KIMI_MODEL_MAX_TOKENS = 32_000;

export const DEFAULT_KIMI_REASONING_MAP: ModelReasoningMap = {
  none: { effort: null, enabled: false },
  off: { effort: null, enabled: false },
  minimal: { effort: "low", enabled: true },
  low: { effort: "low", enabled: true },
  medium: { effort: "high", enabled: true },
  high: { effort: "high", enabled: true },
  xhigh: { effort: "max", enabled: true },
  max: { effort: "max", enabled: true },
};

export const DEFAULT_KIMI_MODEL_CONFIG: KimiModelConfig = {
  contextWindow: 262_144,
  maxTokens: DEFAULT_KIMI_MODEL_MAX_TOKENS,
  input: ["text", "image"],
  reasoning: true,
  reasoningMap: DEFAULT_KIMI_REASONING_MAP,
  thinkingKeep: "all",
  generation: {},
};

export interface KimiModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// Pricing per million tokens in USD (cacheWrite follows the repo convention of matching input).
// Sources: https://www.kimi.com/resources/kimi-k2-7-code-pricing
//          https://www.kimi.com/resources/kimi-k3-pricing
//          pi-ai kimi-coding.json
export const MODEL_COST = {
  standard: { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0.95 },
  highSpeed: { input: 1.9, output: 8, cacheRead: 0.38, cacheWrite: 1.9 },
  k3: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 },
  k3_1Pro: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
  k3_1ProHighSpeed: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4 },
  unknown: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as const satisfies Record<string, KimiModelCost>;

export function resolveKimiModelCost(modelId: string, modelDisplay?: string): KimiModelCost {
  if (modelId === KIMI_K3_MODEL_ID || modelId === KIMI_K3_256K_MODEL_ID) {
    return { ...MODEL_COST.k3 };
  }
  if (modelId === KIMI_K3_1_PRO_MODEL_ID) return { ...MODEL_COST.k3_1Pro };
  if (modelId === KIMI_K3_1_PRO_HIGHSPEED_MODEL_ID) return { ...MODEL_COST.k3_1ProHighSpeed };
  if (modelId === KIMI_K3_2_FLASH_MODEL_ID) return { ...MODEL_COST.unknown };
  if (modelId === KIMI_CODING_MODEL_ID) return { ...MODEL_COST.standard };
  if (
    modelId === KIMI_CODING_HIGHSPEED_MODEL_ID ||
    (!isKimiK3FamilyModel(modelId) && /high\s*speed/i.test(modelDisplay ?? ""))
  ) {
    return { ...MODEL_COST.highSpeed };
  }
  return { ...MODEL_COST.unknown };
}

const KIMI_MODEL_DISPLAY_NAMES: Record<string, string> = {
  [KIMI_CODING_MODEL_ID]: "Kimi for Coding",
  [KIMI_CODING_HIGHSPEED_MODEL_ID]: "Kimi for Coding High Speed",
  [KIMI_K3_MODEL_ID]: "Kimi K3",
  [KIMI_K3_256K_MODEL_ID]: "Kimi K3-256K",
  [KIMI_K3_1_PRO_MODEL_ID]: "Kimi K3.1 Pro",
  [KIMI_K3_1_PRO_HIGHSPEED_MODEL_ID]: "Kimi K3.1 Pro Highspeed",
  [KIMI_K3_2_FLASH_MODEL_ID]: "Kimi K3.2 Flash",
};

export function getDefaultKimiModelDisplayName(modelId: string): string {
  return KIMI_MODEL_DISPLAY_NAMES[modelId] ?? modelId;
}

// Policy: a model's output cap tracks its context window unless the user
// explicitly configured model.maxTokens, keeping maxTokens <= contextWindow
// for every window-tracked model while leaving explicit user caps untouched.
// "Explicitly configured" means any value other than the built-in default:
// the Pi config layer materializes the default maxTokens into the home config
// file, so a deliberate default value is indistinguishable from the default
// and intentionally gets the window cap.
export function isWindowTrackedMaxTokens(
  model: { contextWindow: number; maxTokens: number },
  defaultMaxTokens = DEFAULT_KIMI_MODEL_MAX_TOKENS,
): boolean {
  return model.maxTokens === defaultMaxTokens || model.maxTokens === model.contextWindow;
}

export function withWindowCappedMaxTokens<M extends { contextWindow: number; maxTokens: number }>(
  model: M,
): M {
  if (!isWindowTrackedMaxTokens(model)) return model;
  return { ...model, maxTokens: model.contextWindow };
}

export function mergeInputModalities(
  input: readonly KimiInputModality[],
  extras: Partial<Pick<KimiOAuthExtras, "supportsImageIn" | "supportsVideoIn">>,
): KimiInputModality[] {
  const next = new Set<KimiInputModality>(input);
  next.add("text");
  if (typeof extras.supportsImageIn === "boolean") {
    if (extras.supportsImageIn) next.add("image");
    else next.delete("image");
  }
  if (typeof extras.supportsVideoIn === "boolean") {
    if (extras.supportsVideoIn) next.add("video");
    else next.delete("video");
  }
  return (["text", "image", "video"] as const).filter((modality) => next.has(modality));
}

export function resolveKimiModelConfig(
  config: KimiModelConfig,
  extras: Partial<KimiOAuthExtras>,
): KimiResolvedModelConfig {
  const resolved: KimiResolvedModelConfig = { ...config, input: [...config.input] };
  if (typeof extras.contextLength === "number" && extras.contextLength > 0) {
    resolved.contextWindow = extras.contextLength;
  }
  if (typeof extras.supportsThinkingType === "string") {
    resolved.supportsThinkingType = extras.supportsThinkingType;
    resolved.reasoning = extras.supportsThinkingType !== "no";
  } else if (typeof extras.supportsReasoning === "boolean") {
    resolved.reasoning = extras.supportsReasoning;
  }
  if (typeof extras.supportsImageIn === "boolean" || typeof extras.supportsVideoIn === "boolean") {
    resolved.input = mergeInputModalities(resolved.input, extras);
  }
  if (extras.supportEfforts) resolved.supportEfforts = [...extras.supportEfforts];
  if (extras.defaultEffort) resolved.defaultEffort = extras.defaultEffort;
  return resolved;
}

export interface KimiServerModel {
  id?: unknown;
  display_name?: unknown;
  context_length?: unknown;
  supports_reasoning?: unknown;
  supports_image_in?: unknown;
  supports_video_in?: unknown;
  supports_thinking_type?: unknown;
  protocol?: unknown;
  think_efforts?: unknown;
  // Unified schema (upstream kimi-code #4209): preferred over legacy flat fields.
  limit?: unknown;
  reasoning?: unknown;
  modalities?: unknown;
  tools?: unknown;
}

function parseSupportsThinkingType(value: unknown): "only" | "no" | "both" | undefined {
  if (value === "only" || value === "no" || value === "both") return value;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Server /v1/models uses "response"; kimi-code maps that to openai_responses.
function parseKimiCatalogProtocol(value: unknown): KimiWireProtocol | undefined {
  if (value === "openai" || value === "anthropic" || value === "responses") return value;
  if (value === "response" || value === "openai_responses") return "responses";
  return undefined;
}

function parseThinkEfforts(value: unknown): {
  supportEfforts?: string[];
  defaultEffort?: string;
} {
  if (!isRecord(value) || value.support !== true) return {};
  const validEfforts = Array.isArray(value.valid_efforts)
    ? value.valid_efforts.filter(
        (effort): effort is string => typeof effort === "string" && !!effort,
      )
    : [];
  return {
    ...(validEfforts.length > 0 ? { supportEfforts: validEfforts } : {}),
    ...(typeof value.default_effort === "string" && value.default_effort
      ? { defaultEffort: value.default_effort }
      : {}),
  };
}

// A present unified `reasoning` object always wins over legacy flat fields;
// type "none" clears stale thinking defaults, and a default effort outside
// `valid` is dropped.
export function parseUnifiedReasoning(value: unknown): {
  readonly matched: boolean;
  readonly supportsThinkingType?: "only" | "no" | "both";
  readonly supportsReasoning?: boolean;
  readonly supportEfforts?: string[];
  readonly defaultEffort?: string;
} {
  if (!isRecord(value)) return { matched: false };
  const rawType = value.type;
  const supportsThinkingType =
    rawType === "only" || rawType === "both" ? rawType : rawType === "none" ? "no" : undefined;
  const effort = isRecord(value.effort) ? value.effort : undefined;
  const supportEfforts = Array.isArray(effort?.valid)
    ? effort.valid.filter((e): e is string => typeof e === "string" && !!e)
    : undefined;
  const rawDefault =
    typeof effort?.default === "string" && effort.default ? effort.default : undefined;
  const defaultEffort =
    rawDefault && supportEfforts && !supportEfforts.includes(rawDefault) ? undefined : rawDefault;
  return {
    matched: true,
    ...(supportsThinkingType ? { supportsThinkingType } : {}),
    supportsReasoning: supportsThinkingType !== undefined && supportsThinkingType !== "no",
    ...(supportEfforts && supportEfforts.length > 0 ? { supportEfforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
  };
}

function parseInputModalities(value: unknown): {
  supportsImageIn?: boolean;
  supportsVideoIn?: boolean;
} {
  if (!isRecord(value) || !Array.isArray(value.input)) return {};
  const input = value.input;
  return {
    supportsImageIn: input.includes("image"),
    supportsVideoIn: input.includes("video"),
  };
}

export function parseKimiModelMetadata(model: KimiServerModel): KimiModelMetadata | undefined {
  if (typeof model.id !== "string" || !model.id) return undefined;
  const metadata: KimiModelMetadata = { wireModelId: model.id };
  if (typeof model.display_name === "string") metadata.modelDisplay = model.display_name;
  const limit = isRecord(model.limit) ? model.limit : undefined;
  if (typeof limit?.context === "number" && limit.context > 0) {
    metadata.contextLength = limit.context;
  } else if (typeof model.context_length === "number" && model.context_length > 0) {
    metadata.contextLength = model.context_length;
  }
  const unifiedReasoning = parseUnifiedReasoning(model.reasoning);
  if (unifiedReasoning.matched) {
    const { matched: _, ...fields } = unifiedReasoning;
    Object.assign(metadata, fields);
  } else {
    const thinkingType = parseSupportsThinkingType(model.supports_thinking_type);
    if (thinkingType) {
      metadata.supportsThinkingType = thinkingType;
    } else if (typeof model.supports_reasoning === "boolean") {
      metadata.supportsReasoning = model.supports_reasoning;
    }
    Object.assign(metadata, parseThinkEfforts(model.think_efforts));
  }
  const modalities = parseInputModalities(model.modalities);
  if (modalities.supportsImageIn !== undefined) {
    metadata.supportsImageIn = modalities.supportsImageIn;
    metadata.supportsVideoIn = modalities.supportsVideoIn;
  } else {
    if (typeof model.supports_image_in === "boolean") {
      metadata.supportsImageIn = model.supports_image_in;
    }
    if (typeof model.supports_video_in === "boolean") {
      metadata.supportsVideoIn = model.supports_video_in;
    }
  }
  const protocol = parseKimiCatalogProtocol(model.protocol);
  if (protocol) metadata.protocol = protocol;
  return metadata;
}

export function buildModelsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
}

export interface DiscoverKimiModelMetadataOptions {
  timeoutMs?: number;
  // 401 recovery for runtime callers (extension startup, Magpie provider.models).
  // oauth-core.ts's login/refresh flows must NOT pass this while holding the
  // sidecar lock, or refresh re-enters the lock.
  refreshAccessToken?: (currentToken: string) => Promise<string | null>;
  /** Alias for refreshAccessToken, matching the Magpie glue contract. */
  refresh?: (currentToken: string) => Promise<string | null>;
  region?: KimiRegion;
  protocol?: KimiWireProtocol;
  baseUrl?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
}

export function resolveKimiModelsBaseUrl(
  options: Pick<DiscoverKimiModelMetadataOptions, "baseUrl" | "env" | "protocol" | "region"> = {},
): string {
  const env = options.env ?? process.env;
  const explicit = options.baseUrl?.trim() || env.KIMI_CODE_BASE_URL || env.KIMI_BASE_URL;
  const baseUrl =
    explicit?.trim() ||
    getDefaultBaseUrl(
      options.protocol ?? ENV_KIMI_CODE_PROTOCOL,
      options.region ?? currentKimiRegion(),
    );
  return baseUrl;
}

// Both official managed deployments serve /coding/v1/models.
export function isOfficialKimiModelsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.origin === "https://api.kimi.com" || parsed.origin === "https://api.kimi.ai") &&
      parsed.pathname === "/coding/v1/models"
    );
  } catch {
    return false;
  }
}

export function discoverKimiModelMetadata(
  accessToken: string,
  options?: DiscoverKimiModelMetadataOptions,
): Promise<KimiOAuthExtras>;
export function discoverKimiModelMetadata(
  accessToken: string,
  protocol?: KimiWireProtocol,
  options?: DiscoverKimiModelMetadataOptions,
): Promise<KimiOAuthExtras>;
export async function discoverKimiModelMetadata(
  accessToken: string,
  protocolOrOptions: KimiWireProtocol | DiscoverKimiModelMetadataOptions = {},
  maybeOptions: DiscoverKimiModelMetadataOptions = {},
): Promise<KimiOAuthExtras> {
  const options: DiscoverKimiModelMetadataOptions =
    typeof protocolOrOptions === "string"
      ? { ...maybeOptions, protocol: protocolOrOptions }
      : { ...maybeOptions, ...protocolOrOptions };
  if (!accessToken) return {};
  const modelsUrl = buildModelsUrl(resolveKimiModelsBaseUrl(options));
  if (!isOfficialKimiModelsUrl(modelsUrl)) return {};
  const timeoutMs = options.timeoutMs ?? DEFAULT_KIMI_DISCOVERY_TIMEOUT_MS;
  const refresh = options.refreshAccessToken ?? options.refresh;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  // Each attempt gets its own timeout controller so a slow 401 refresh never
  // eats the retry's budget. The timer covers both headers and body read, and
  // aborts even a mocked Response whose body stream is not signal-wired.
  const fetchModelsPayload = async (
    token: string,
  ): Promise<{ status: number; ok: boolean; payload?: { data?: unknown } }> => {
    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    let response: Response | undefined;
    let timeout: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        if (response?.body) void response.body.cancel().catch(() => {});
        reject(signal.reason ?? new Error("This operation was aborted"));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      if (timeoutMs > 0) {
        timeout = setTimeout(() => controller.abort(), timeoutMs);
        timeout.unref();
      }
      const request = (async () => {
        const res = await fetchImpl(modelsUrl, {
          signal,
          headers: {
            ...getKimiProviderHeaders(options.env),
            ...options.headers,
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
        });
        response = res;
        if (!res.ok) return { status: res.status, ok: false };
        const payload = (await res.json()) as { data?: unknown };
        return { status: res.status, ok: true, payload };
      })();
      return await Promise.race([request, aborted]);
    } finally {
      if (timeout) clearTimeout(timeout);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  };
  try {
    let result = await fetchModelsPayload(accessToken);
    if (result.status === 401 && refresh) {
      const refreshed = await refresh(accessToken);
      if (refreshed && refreshed !== accessToken) {
        result = await fetchModelsPayload(refreshed);
      }
    }
    if (!result.ok || !result.payload) return {};
    const list = Array.isArray(result.payload.data)
      ? (result.payload.data as KimiServerModel[])
      : [];
    const modelCatalog: Record<string, KimiModelMetadata> = {};
    for (const model of list) {
      const metadata = parseKimiModelMetadata(model);
      if (metadata) modelCatalog[metadata.wireModelId!] = metadata;
    }
    const preferred = modelCatalog[KIMI_CODING_MODEL_ID];
    if (!preferred) {
      return Object.keys(modelCatalog).length > 0
        ? { modelCatalog, modelCatalogVersion: KIMI_MODEL_CATALOG_VERSION }
        : {};
    }
    return { ...preferred, modelCatalog, modelCatalogVersion: KIMI_MODEL_CATALOG_VERSION };
  } catch {
    if (options.signal?.aborted) throw options.signal.reason;
    return {};
  }
}

export function getKimiModelMetadata(extras: KimiOAuthExtras, modelId: string): KimiModelMetadata {
  const discovered = extras.modelCatalog?.[modelId];
  if (discovered) return discovered;
  return modelId === KIMI_CODING_MODEL_ID ? extras : {};
}

export function catalogModelIds(extras: KimiOAuthExtras): string[] {
  if (extras.modelCatalogVersion === KIMI_MODEL_CATALOG_VERSION && extras.modelCatalog) {
    return Object.keys(extras.modelCatalog);
  }
  return [KIMI_CODING_MODEL_ID, KIMI_CODING_HIGHSPEED_MODEL_ID, KIMI_K3_MODEL_ID];
}

const KIMI_DISCOVERY_KEYS = [
  "wireModelId",
  "modelDisplay",
  "contextLength",
  "supportsReasoning",
  "supportsImageIn",
  "supportsVideoIn",
  "supportsThinkingType",
  "protocol",
  "supportEfforts",
  "defaultEffort",
  "modelCatalog",
] as const;

// Credentials always carry access/refresh/expires, so discovery presence must
// be checked on the metadata fields themselves.
export function hasKimiModelMetadata(extras: KimiOAuthExtras): boolean {
  return KIMI_DISCOVERY_KEYS.some((key) => extras[key] !== undefined);
}

export function buildKimiThinkingLevelMap(
  reasoningMap: ModelReasoningMap,
  extras: Pick<KimiModelMetadata, "supportEfforts" | "supportsThinkingType">,
): KimiThinkingLevelMap | undefined {
  if (!extras.supportEfforts?.length) return undefined;
  const map: KimiThinkingLevelMap = {
    off: extras.supportsThinkingType === "only" ? null : "off",
  };
  for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
    const entry = reasoningMap[level];
    map[level] =
      entry?.enabled && entry.effort && extras.supportEfforts.includes(entry.effort)
        ? entry.effort
        : null;
  }
  return map;
}

export const buildThinkingLevelMap = buildKimiThinkingLevelMap;

export interface KimiMergeableModel {
  id: string;
  name: string;
  reasoning: boolean;
  input: readonly string[];
  cost: KimiModelCost;
  contextWindow: number;
  maxTokens: number;
  thinkingLevelMap?: KimiThinkingLevelMap;
  wireModelId?: string;
  supportsThinkingType?: "only" | "no" | "both";
  wireProtocol?: KimiWireProtocol;
  supportEfforts?: string[];
  defaultEffort?: string;
}

export function applyKimiModelMetadata<M extends KimiMergeableModel>(
  model: M,
  extras: KimiModelMetadata,
  reasoningMap?: ModelReasoningMap,
): M {
  // Capture before extras grow the window: a window-tracked cap must follow
  // the new window (or shrink with it), while an explicit cap survives unchanged.
  const windowTracked = isWindowTrackedMaxTokens(model);
  const next: KimiMergeableModel = { ...model };
  if (typeof extras.modelDisplay === "string" && extras.modelDisplay) {
    next.name =
      model.id === KIMI_K3_MODEL_ID && /^k3$/i.test(extras.modelDisplay)
        ? "Kimi K3"
        : extras.modelDisplay;
    next.cost = resolveKimiModelCost(model.id, extras.modelDisplay);
  }
  if (typeof extras.contextLength === "number" && extras.contextLength > 0) {
    next.contextWindow = extras.contextLength;
  }
  if (typeof extras.wireModelId === "string" && extras.wireModelId) {
    next.wireModelId = extras.wireModelId;
  }
  if (typeof extras.supportsThinkingType === "string") {
    next.reasoning = extras.supportsThinkingType !== "no";
    next.supportsThinkingType = extras.supportsThinkingType;
  } else if (typeof extras.supportsReasoning === "boolean") {
    next.reasoning = extras.supportsReasoning;
    next.supportsThinkingType = undefined;
  }
  if (typeof extras.supportsImageIn === "boolean" || typeof extras.supportsVideoIn === "boolean") {
    next.input = mergeInputModalities(next.input as readonly KimiInputModality[], extras);
  }
  if (extras.protocol) next.wireProtocol = extras.protocol;
  if (extras.supportEfforts) next.supportEfforts = [...extras.supportEfforts];
  else delete next.supportEfforts;
  if (extras.defaultEffort) next.defaultEffort = extras.defaultEffort;
  else delete next.defaultEffort;
  if (reasoningMap) {
    const thinkingLevelMap = buildKimiThinkingLevelMap(reasoningMap, extras);
    if (thinkingLevelMap) next.thinkingLevelMap = thinkingLevelMap;
    else delete next.thinkingLevelMap;
  }
  if (windowTracked) next.maxTokens = next.contextWindow;
  return next as M;
}

// OpenCode / Magpie provider.models entry. The map key (and `id`) stays the
// stable catalog model id while `api.id` carries the discovered wire model id
// that Magpie sends as the request body's `model` field.
export interface KimiProviderModel {
  id: string;
  name: string;
  status: "active";
  api: {
    id: string;
    url: string;
    npm: string;
  };
  limit: {
    context: number;
    output: number;
  };
  cost: {
    input: number;
    output: number;
    cache: { read: number; write: number };
  };
  capabilities: {
    reasoning: boolean;
    attachment: boolean;
    toolcall: boolean;
    input: Record<"text" | "image" | "video" | "audio" | "pdf", boolean>;
    output: Record<"text" | "image" | "video" | "audio" | "pdf", boolean>;
  };
  variants: Record<string, Record<string, string>>;
  wireModelId?: string;
  wireProtocol?: KimiWireProtocol;
  supportsThinkingType?: "only" | "no" | "both";
  supportEfforts?: string[];
  defaultEffort?: string;
}

export interface BuildKimiProviderModelsOptions {
  config?: KimiModelConfig;
  protocol?: KimiWireProtocol;
  region?: KimiRegion;
  baseUrl?: string;
  env?: NodeJS.ProcessEnv;
  npm?: string;
}

export function buildKimiProviderModels(
  extras: KimiOAuthExtras,
  options: BuildKimiProviderModelsOptions = {},
): Record<string, KimiProviderModel> {
  const config = options.config ?? DEFAULT_KIMI_MODEL_CONFIG;
  const protocol = options.protocol ?? ENV_KIMI_CODE_PROTOCOL;
  const url =
    options.baseUrl ??
    resolveKimiModelsBaseUrl({ env: options.env, protocol, region: options.region });
  const npm =
    options.npm ??
    (protocol === "anthropic"
      ? "@ai-sdk/anthropic"
      : protocol === "responses"
        ? "@ai-sdk/openai"
        : "@ai-sdk/openai-compatible");

  const models: Record<string, KimiProviderModel> = {};
  for (const modelId of catalogModelIds(extras)) {
    const base: KimiMergeableModel = withWindowCappedMaxTokens({
      id: modelId,
      name: getDefaultKimiModelDisplayName(modelId),
      reasoning: config.reasoning,
      input: [...config.input] as string[],
      cost: resolveKimiModelCost(modelId),
      contextWindow: config.contextWindow,
      maxTokens: config.maxTokens,
    });
    const merged = applyKimiModelMetadata(
      base,
      getKimiModelMetadata(extras, modelId),
      config.reasoningMap,
    );
    const input = mergeInputModalities(merged.input as readonly KimiInputModality[], {});
    const variants: Record<string, Record<string, string>> = {};
    if (merged.reasoning && merged.thinkingLevelMap) {
      for (const [level, effort] of Object.entries(merged.thinkingLevelMap)) {
        if (!effort) continue;
        variants[level] = protocol === "anthropic" ? { effort } : { reasoningEffort: effort };
      }
    }
    const wireModelId = merged.wireModelId || modelId;
    models[modelId] = {
      id: modelId,
      name: merged.name,
      status: "active",
      api: { id: wireModelId, url, npm },
      limit: { context: merged.contextWindow, output: merged.maxTokens },
      cost: {
        input: merged.cost.input,
        output: merged.cost.output,
        cache: { read: merged.cost.cacheRead, write: merged.cost.cacheWrite },
      },
      capabilities: {
        reasoning: merged.reasoning,
        attachment: input.some((modality) => modality !== "text"),
        toolcall: true,
        input: {
          text: true,
          image: input.includes("image"),
          video: input.includes("video"),
          audio: false,
          pdf: false,
        },
        output: { text: true, image: false, video: false, audio: false, pdf: false },
      },
      variants,
      ...(merged.wireModelId ? { wireModelId: merged.wireModelId } : {}),
      ...(merged.wireProtocol ? { wireProtocol: merged.wireProtocol } : {}),
      ...(merged.supportsThinkingType ? { supportsThinkingType: merged.supportsThinkingType } : {}),
      ...(merged.supportEfforts ? { supportEfforts: [...merged.supportEfforts] } : {}),
      ...(merged.defaultEffort ? { defaultEffort: merged.defaultEffort } : {}),
    };
  }
  return models;
}
