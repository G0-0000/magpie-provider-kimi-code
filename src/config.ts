// Native Magpie plugin options for Kimi Code.
//
// Magpie hands plugin options over as plain JSON and leaves unset keys
// undefined rather than filling `magpie.options` defaults from package.json.
// Defaults therefore live here in code, with environment variables acting
// only as fallbacks when an option is absent.

import { getDefaultBaseUrl, type KimiRegion, type KimiWireProtocol } from "./constants.ts";

export type KimiInputModality = "text" | "image" | "video";

export interface ModelReasoningEntry {
  effort: string | null;
  enabled: boolean;
}

export type ModelReasoningMap = Record<string, ModelReasoningEntry>;

export interface ModelGeneration {
  temperature?: number;
  topP?: number;
  maxCompletionTokens?: number;
}

export interface ModelConfig {
  contextWindow: number;
  maxTokens: number;
  input: KimiInputModality[];
  reasoning: boolean;
  reasoningMap: ModelReasoningMap;
  thinkingKeep: "all" | "last" | "none" | null;
  generation: ModelGeneration;
}

export interface KimiResolvedModelConfig extends ModelConfig {
  supportsThinkingType?: "only" | "no" | "both";
  supportEfforts?: string[];
  defaultEffort?: string;
}

export class ConfigError extends Error {
  public readonly configPath: string;
  public readonly pointer?: string;

  constructor(message: string, configPath: string, pointer?: string) {
    super(pointer ? `${configPath}${pointer}: ${message}` : `${configPath}: ${message}`);
    this.name = "ConfigError";
    this.configPath = configPath;
    this.pointer = pointer;
  }
}

/** Built-in defaults for the model surface and upload behavior. */
export interface KimiCodeDefaults {
  model: ModelConfig;
  uploads: { thresholdBytes: number };
}

export const DEFAULT_KIMI_CODE_CONFIG: KimiCodeDefaults = {
  model: {
    contextWindow: 262144,
    maxTokens: 32000,
    input: ["text", "image"],
    reasoning: true,
    reasoningMap: {
      none: { effort: null, enabled: false },
      off: { effort: null, enabled: false },
      minimal: { effort: "low", enabled: true },
      low: { effort: "low", enabled: true },
      medium: { effort: "high", enabled: true },
      high: { effort: "high", enabled: true },
      xhigh: { effort: "max", enabled: true },
      max: { effort: "max", enabled: true },
    },
    thinkingKeep: "all",
    generation: {},
  },
  uploads: { thresholdBytes: 1048576 },
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const KIMI_PLUGIN_REGIONS = ["auto", "mainland-cn", "global"] as const;
export type KimiPluginRegion = (typeof KIMI_PLUGIN_REGIONS)[number];

export const KIMI_CACHE_RETENTIONS = ["none", "short", "long"] as const;
export type KimiCacheRetention = (typeof KIMI_CACHE_RETENTIONS)[number];

export interface KimiPluginOptions {
  protocol?: KimiWireProtocol;
  region?: KimiPluginRegion;
  uploadThresholdBytes?: number;
  thinkingKeep?: "all" | "last" | "none" | null;
  generation?: ModelGeneration;
  customHeaders?: Record<string, string>;
  contextWindow?: number;
  maxTokens?: number;
  input?: KimiInputModality[];
  reasoning?: boolean;
  cacheRetention?: KimiCacheRetention;
}

export const DEFAULT_KIMI_PLUGIN_OPTIONS: Readonly<KimiPluginOptions> = Object.freeze({
  protocol: "responses",
  region: "auto",
  uploadThresholdBytes: 1_048_576,
  thinkingKeep: "all",
  generation: Object.freeze({}),
  customHeaders: Object.freeze({}),
});

export interface KimiNativeConfig {
  protocol: KimiWireProtocol;
  region: KimiPluginRegion;
  uploads: { thresholdBytes: number };
  model: ModelConfig;
  customHeaders: Record<string, string>;
  cacheRetention: KimiCacheRetention;
}

const NATIVE_OPTION_KEYS = new Set([
  "protocol",
  "region",
  "uploadThresholdBytes",
  "thinkingKeep",
  "generation",
  "customHeaders",
  "contextWindow",
  "maxTokens",
  "input",
  "reasoning",
  "cacheRetention",
]);
const NATIVE_GENERATION_KEYS = new Set(["temperature", "topP", "maxCompletionTokens"]);
const WIRE_PROTOCOLS = new Set<KimiWireProtocol>(["openai", "anthropic", "responses"]);
const THINKING_KEEPS = new Set(["all", "last", "none"]);
const INPUT_MODALITIES = new Set<KimiInputModality>(["text", "image", "video"]);
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// eslint-disable-next-line no-control-regex -- intentional: rejects C0 controls and DEL in custom header values (ASCII sanitization).
const HEADER_CONTROL_CHARS = /[\x00-\x1F\x7F]/;

// Keep in sync with the reserved provider header set in src/device.ts.
const RESERVED_PROVIDER_HEADERS = new Set([
  "accept",
  "anthropic-version",
  "authorization",
  "content-type",
  "user-agent",
  "x-api-key",
]);

function isReservedProviderHeader(name: string): boolean {
  const normalized = name.toLowerCase();
  return RESERVED_PROVIDER_HEADERS.has(normalized) || normalized.startsWith("x-msh-");
}

// Environment fallback keys mirroring the legacy Pi extension variables.
const ENV_KIMI_UPLOAD_THRESHOLD_BYTES = "KIMI_CODE_UPLOAD_THRESHOLD_BYTES";
const ENV_KIMI_MODEL_TEMPERATURE = "KIMI_MODEL_TEMPERATURE";
const ENV_KIMI_MODEL_TOP_P = "KIMI_MODEL_TOP_P";
const ENV_KIMI_MODEL_MAX_COMPLETION_TOKENS = "KIMI_MODEL_MAX_COMPLETION_TOKENS";
const ENV_KIMI_MODEL_MAX_CONTEXT_SIZE = "KIMI_MODEL_MAX_CONTEXT_SIZE";

function nativeOptionError(configPath: string, message: string): ConfigError {
  return new ConfigError(`Invalid Kimi Code plugin option: ${message}`, configPath);
}

function readNativePositiveInteger(value: unknown, configPath: string, fallback?: number): number {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    throw nativeOptionError(configPath, "expected a positive integer");
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw nativeOptionError(
      configPath,
      `expected a positive integer, got ${typeof value === "number" ? value : typeof value}`,
    );
  }
  return value;
}

function readNativeFiniteNumber(value: unknown, configPath: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw nativeOptionError(configPath, `expected a finite number, got ${typeof value}`);
  }
  return value;
}

function readNativePositiveEnv(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key]?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function readNativeFiniteEnv(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key]?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseNativeCustomHeaders(value: unknown, configPath: string): Record<string, string> {
  if (!isRecord(value)) {
    throw nativeOptionError(configPath, "expected an object mapping header names to strings");
  }
  const headers: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(value)) {
    if (!HEADER_NAME_PATTERN.test(rawName)) {
      throw nativeOptionError(`${configPath}.${rawName}`, "invalid HTTP header name");
    }
    if (isReservedProviderHeader(rawName)) {
      throw nativeOptionError(
        `${configPath}.${rawName}`,
        "this header is managed by the Kimi Code plugin and cannot be overridden",
      );
    }
    if (typeof rawValue !== "string" || !rawValue.trim()) {
      throw nativeOptionError(`${configPath}.${rawName}`, "expected a non-empty string value");
    }
    if (HEADER_CONTROL_CHARS.test(rawValue)) {
      throw nativeOptionError(
        `${configPath}.${rawName}`,
        "control characters are not allowed in header values",
      );
    }
    headers[rawName] = rawValue.trim();
  }
  return headers;
}

function parseNativeGeneration(value: unknown, configPath: string): ModelGeneration {
  if (!isRecord(value)) {
    throw nativeOptionError(configPath, "expected an object");
  }
  const generation: ModelGeneration = {};
  for (const key of Object.keys(value)) {
    if (!NATIVE_GENERATION_KEYS.has(key)) {
      throw nativeOptionError(
        `${configPath}.${key}`,
        'unknown generation option (supported: "temperature", "topP", "maxCompletionTokens")',
      );
    }
  }
  if (value.temperature !== undefined) {
    generation.temperature = readNativeFiniteNumber(value.temperature, `${configPath}.temperature`);
  }
  if (value.topP !== undefined) {
    generation.topP = readNativeFiniteNumber(value.topP, `${configPath}.topP`);
  }
  if (value.maxCompletionTokens !== undefined) {
    generation.maxCompletionTokens = readNativePositiveInteger(
      value.maxCompletionTokens,
      `${configPath}.maxCompletionTokens`,
    );
  }
  return generation;
}

function parseNativeInput(value: unknown, configPath: string): KimiInputModality[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw nativeOptionError(configPath, 'expected a non-empty array of "text", "image", "video"');
  }
  const input: KimiInputModality[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !INPUT_MODALITIES.has(entry as KimiInputModality)) {
      throw nativeOptionError(configPath, `unsupported input modality ${JSON.stringify(entry)}`);
    }
    if (!input.includes(entry as KimiInputModality)) input.push(entry as KimiInputModality);
  }
  if (!input.includes("text")) input.unshift("text");
  return input;
}

/**
 * Resolve native Magpie plugin options plus environment fallbacks into the
 * provider's configuration. Invalid user-supplied options fail loudly with
 * the offending key path; unset keys use documented defaults.
 */
export function loadKimiNativeConfig(
  options?: unknown,
  env: NodeJS.ProcessEnv = process.env,
): KimiNativeConfig {
  const source = options === undefined || options === null ? {} : options;
  if (!isRecord(source)) {
    throw nativeOptionError("options", `expected a plain JSON object, got ${typeof source}`);
  }
  for (const key of Object.keys(source)) {
    if (!NATIVE_OPTION_KEYS.has(key)) {
      throw nativeOptionError(
        `options.${key}`,
        `unknown option (supported: ${[...NATIVE_OPTION_KEYS].join(", ")})`,
      );
    }
  }

  let protocol: KimiWireProtocol = "responses";
  if (source.protocol !== undefined) {
    if (!WIRE_PROTOCOLS.has(source.protocol as KimiWireProtocol)) {
      throw nativeOptionError("options.protocol", 'expected "responses", "openai", or "anthropic"');
    }
    protocol = source.protocol as KimiWireProtocol;
  } else if (
    env.KIMI_CODE_PROTOCOL &&
    WIRE_PROTOCOLS.has(env.KIMI_CODE_PROTOCOL as KimiWireProtocol)
  ) {
    protocol = env.KIMI_CODE_PROTOCOL as KimiWireProtocol;
  }

  let region: KimiPluginRegion = "auto";
  if (source.region !== undefined) {
    if (!(KIMI_PLUGIN_REGIONS as readonly unknown[]).includes(source.region)) {
      throw nativeOptionError("options.region", 'expected "auto", "mainland-cn", or "global"');
    }
    region = source.region as KimiPluginRegion;
  }

  const uploadThresholdBytes =
    source.uploadThresholdBytes !== undefined
      ? readNativePositiveInteger(source.uploadThresholdBytes, "options.uploadThresholdBytes")
      : (readNativePositiveEnv(env, ENV_KIMI_UPLOAD_THRESHOLD_BYTES) ?? 1_048_576);

  let thinkingKeep: "all" | "last" | "none" | null = "all";
  if (source.thinkingKeep !== undefined) {
    if (source.thinkingKeep !== null && !THINKING_KEEPS.has(source.thinkingKeep as string)) {
      throw nativeOptionError("options.thinkingKeep", 'expected "all", "last", "none", or null');
    }
    thinkingKeep = source.thinkingKeep as "all" | "last" | "none" | null;
  } else {
    const envKeep = env.KIMI_MODEL_THINKING_KEEP?.trim();
    if (envKeep === "null") thinkingKeep = null;
    else if (envKeep && THINKING_KEEPS.has(envKeep)) {
      thinkingKeep = envKeep as "all" | "last" | "none";
    }
  }

  const optionGeneration =
    source.generation === undefined
      ? {}
      : parseNativeGeneration(source.generation, "options.generation");
  const envTemperature = readNativeFiniteEnv(env, ENV_KIMI_MODEL_TEMPERATURE);
  const envTopP = readNativeFiniteEnv(env, ENV_KIMI_MODEL_TOP_P);
  const envMaxCompletionTokens = readNativePositiveEnv(env, ENV_KIMI_MODEL_MAX_COMPLETION_TOKENS);
  const generation: ModelGeneration = {};
  const temperature = optionGeneration.temperature ?? envTemperature;
  const topP = optionGeneration.topP ?? envTopP;
  const maxCompletionTokens = optionGeneration.maxCompletionTokens ?? envMaxCompletionTokens;
  if (temperature !== undefined) generation.temperature = temperature;
  if (topP !== undefined) generation.topP = topP;
  if (maxCompletionTokens !== undefined) generation.maxCompletionTokens = maxCompletionTokens;

  const customHeaders =
    source.customHeaders === undefined
      ? {}
      : parseNativeCustomHeaders(source.customHeaders, "options.customHeaders");

  const baseModel = clone(DEFAULT_KIMI_CODE_CONFIG.model);
  const contextWindow =
    source.contextWindow !== undefined
      ? readNativePositiveInteger(source.contextWindow, "options.contextWindow")
      : (readNativePositiveEnv(env, ENV_KIMI_MODEL_MAX_CONTEXT_SIZE) ?? baseModel.contextWindow);
  const maxTokens =
    source.maxTokens !== undefined
      ? readNativePositiveInteger(source.maxTokens, "options.maxTokens")
      : baseModel.maxTokens;

  let input = baseModel.input;
  if (source.input !== undefined) {
    input = parseNativeInput(source.input, "options.input");
  } else if (env.KIMI_MODEL_CAPABILITIES) {
    const capabilities = env.KIMI_MODEL_CAPABILITIES.split(",").map((item) => item.trim());
    if (capabilities.includes("image_in")) input = ["text", "image"];
  }

  let reasoning = baseModel.reasoning;
  if (source.reasoning !== undefined) {
    if (typeof source.reasoning !== "boolean") {
      throw nativeOptionError("options.reasoning", "expected a boolean");
    }
    reasoning = source.reasoning;
  } else if (env.KIMI_MODEL_CAPABILITIES) {
    const capabilities = env.KIMI_MODEL_CAPABILITIES.split(",").map((item) => item.trim());
    if (capabilities.includes("thinking") || capabilities.includes("always_thinking")) {
      reasoning = true;
    }
  }

  let cacheRetention: KimiCacheRetention = "short";
  if (source.cacheRetention !== undefined) {
    if (!(KIMI_CACHE_RETENTIONS as readonly unknown[]).includes(source.cacheRetention)) {
      throw nativeOptionError("options.cacheRetention", 'expected "none", "short", or "long"');
    }
    cacheRetention = source.cacheRetention as KimiCacheRetention;
  } else {
    const envRetention = env.PI_CACHE_RETENTION?.trim();
    if ((KIMI_CACHE_RETENTIONS as readonly string[]).includes(envRetention ?? "")) {
      cacheRetention = envRetention as KimiCacheRetention;
    }
  }

  return {
    protocol,
    region,
    uploads: { thresholdBytes: uploadThresholdBytes },
    model: {
      ...baseModel,
      contextWindow,
      maxTokens,
      input,
      reasoning,
      thinkingKeep,
      generation,
      reasoningMap: clone(baseModel.reasoningMap),
    },
    customHeaders,
    cacheRetention,
  };
}

/** Resolve the default concrete region for new logins and unsigned requests. */
export function resolveKimiDefaultRegion(
  config: Pick<KimiNativeConfig, "region">,
  env: NodeJS.ProcessEnv = process.env,
): KimiRegion {
  if (config.region === "mainland-cn" || config.region === "global") return config.region;
  const envRegion = env.KIMI_CODE_REGION?.trim();
  if (envRegion === "mainland-cn" || envRegion === "global") return envRegion;
  return "mainland-cn";
}

/** An account's explicit login region wins; plugin options/env are fallbacks. */
export function resolveKimiAccountRegion(
  auth: { region?: unknown; metadata?: Record<string, unknown> | undefined } | undefined,
  config: Pick<KimiNativeConfig, "region">,
  env: NodeJS.ProcessEnv = process.env,
): KimiRegion {
  const stored = auth?.region ?? auth?.metadata?.region;
  if (stored === "mainland-cn" || stored === "global") return stored;
  return resolveKimiDefaultRegion(config, env);
}

/** Map the plugin's wire protocol to the AI SDK package Magpie loads. */
export function getKimiSdkPackage(protocol: KimiWireProtocol): string {
  if (protocol === "anthropic") return "@ai-sdk/anthropic";
  if (protocol === "responses") return "@ai-sdk/openai";
  return "@ai-sdk/openai-compatible";
}

/**
 * Derive the provider base URL from the effective protocol and region without
 * reading module-load captures, so a hook reload picks up option changes.
 */
export function resolveKimiNativeBaseUrl(
  protocol: KimiWireProtocol,
  region: KimiRegion,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env.KIMI_CODE_BASE_URL || env.KIMI_BASE_URL;
  if (explicit?.trim()) return explicit.trim().replace(/\/+$/, "");
  return getDefaultBaseUrl(protocol, region);
}
