// Neutral structural types for the pure Kimi core (payload, models, usage, headers, errors).
// These mirror the shapes the payload pipeline consumes without importing
// Pi runtime types or the Pi-layered config module.

export type JsonRecord = Record<string, unknown>;

export type CacheRetention = "none" | "short" | "long";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelReasoningEntry {
  effort: string | null;
  enabled: boolean;
}

export type ModelReasoningMap = Record<string, ModelReasoningEntry>;

export type KimiInputModality = "text" | "image" | "video";

export interface ModelGeneration {
  temperature?: number;
  topP?: number;
  maxCompletionTokens?: number;
}

// Structural mirror of config.ts's ModelConfig so the native model core does
// not import the Pi-layered config module.
export interface KimiModelConfig {
  contextWindow: number;
  maxTokens: number;
  input: KimiInputModality[];
  reasoning: boolean;
  reasoningMap: ModelReasoningMap;
  thinkingKeep: "all" | "last" | "none" | null;
  generation: ModelGeneration;
}

export interface KimiResolvedModelConfig extends KimiModelConfig {
  supportsThinkingType?: "only" | "no" | "both";
  supportEfforts?: string[];
  defaultEffort?: string;
}

// Type alias (not interface) so Object.entries infers string | null values.
export type KimiThinkingLevelMap = {
  off?: string | null;
  minimal?: string | null;
  low?: string | null;
  medium?: string | null;
  high?: string | null;
  xhigh?: string | null;
  max?: string | null;
};

export interface KimiPayloadModelConfig {
  contextWindow: number;
  maxTokens: number;
  reasoningMap: Record<string, ModelReasoningEntry>;
  thinkingKeep: "all" | "last" | "none" | null;
  generation: {
    temperature?: number;
    topP?: number;
    maxCompletionTokens?: number;
  };
  supportsThinkingType?: "only" | "no" | "both";
  supportEfforts?: string[];
  defaultEffort?: string;
}
