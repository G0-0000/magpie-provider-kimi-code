// Pi-runtime-independent usage and account core.
//
// Owns /v1/usages + /v1/me parsing (quota windows, legacy usage/limits rows,
// booster wallet fixed-point amounts, timezone-aware reset rendering) and maps
// them to Magpie's auth.usage shape. Token storage and host account locks stay
// outside this module; 401 recovery uses an injected refresh callback or the
// sidecar-coordinated refresh in oauth-core.ts.

import {
  type KimiRegion,
  type KimiWireProtocol,
  currentKimiRegion,
  getBaseUrl,
  getDefaultBaseUrl,
  normalizeKimiBaseV1,
} from "./constants.ts";
import { getKimiProviderHeaders } from "./device.ts";
import {
  KimiLoginRequiredError,
  type KimiTokenSet,
  refreshSidecarAndPeerRecover,
} from "./oauth-core.ts";

const RESET_TIME_KEYS = [
  "resetTime",
  "reset_time",
  "resetAt",
  "reset_at",
  "resetsAt",
  "resets_at",
  "nextResetTime",
  "next_reset_time",
] as const;

export interface UsageRow {
  label: string;
  used: number;
  limit: number;
  resetTime?: string;
}

export interface UsageFormatOptions {
  now?: Date;
  timeZone?: string;
}

export interface KimiUsageSnapshot {
  summary: string;
}

export interface KimiBoosterWalletInfo {
  balanceCents: bigint;
  monthlyChargeLimitEnabled: boolean;
  monthlyChargeLimitCents: bigint;
  monthlyUsedCents: bigint;
  currency: string;
}

const FIXED_POINT_CENTS = 1_000_000n;

function toNumber(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toOptionalNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toStringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function getResetTime(record: Record<string, unknown>): string | undefined {
  for (const key of RESET_TIME_KEYS) {
    const value = toStringValue(record[key]);
    if (value) return value;
  }
  return undefined;
}

function toBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  return null;
}

function fixedPointToCents(value: bigint): bigint {
  if (value > 0n && value < FIXED_POINT_CENTS) return 1n;
  return (value + FIXED_POINT_CENTS / 2n) / FIXED_POINT_CENTS;
}

function parseMoney(value: unknown): { cents: bigint; currency: string } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const cents = toBigInt(record.priceInCents);
  if (cents === null) return null;
  return {
    cents,
    currency: typeof record.currency === "string" ? record.currency : "",
  };
}

export function parseKimiBoosterWallet(value: unknown): KimiBoosterWalletInfo | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const balance = record.balance;
  if (typeof balance !== "object" || balance === null || Array.isArray(balance)) return null;
  const balanceRecord = balance as Record<string, unknown>;
  if (balanceRecord.type !== "BOOSTER") return null;
  const amount = toBigInt(balanceRecord.amount);
  if (amount === null || amount <= 0n) return null;

  const amountLeft = toBigInt(balanceRecord.amountLeft);
  const monthlyLimit = parseMoney(record.monthlyChargeLimit);
  const monthlyUsed = parseMoney(record.monthlyUsed);
  return {
    balanceCents: amountLeft === null ? 0n : fixedPointToCents(amountLeft),
    monthlyChargeLimitEnabled: record.monthlyChargeLimitEnabled === true,
    monthlyChargeLimitCents: monthlyLimit?.cents ?? 0n,
    monthlyUsedCents: monthlyUsed?.cents ?? 0n,
    currency: monthlyLimit?.currency || monthlyUsed?.currency || "USD",
  };
}

export function formatKimiCurrency(cents: bigint, currency: string): string {
  const symbol =
    currency.toUpperCase() === "USD" ? "$" : currency.toUpperCase() === "CNY" ? "¥" : "";
  const sign = cents < 0n ? "-" : "";
  const absolute = cents < 0n ? -cents : cents;
  const amount = `${sign}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
  return symbol ? `${symbol}${amount}` : `${amount} ${currency}`.trim();
}

function formatExtraUsage(info: KimiBoosterWalletInfo): string[] {
  const hasMonthlyLimit = info.monthlyChargeLimitEnabled && info.monthlyChargeLimitCents > 0n;
  const lines = ["Extra Usage"];
  if (hasMonthlyLimit) {
    const used =
      info.monthlyUsedCents < info.monthlyChargeLimitCents
        ? info.monthlyUsedCents
        : info.monthlyChargeLimitCents;
    const percent = Number(
      (used * 100n + info.monthlyChargeLimitCents / 2n) / info.monthlyChargeLimitCents,
    );
    const barUnits = Number((used * 400n) / info.monthlyChargeLimitCents);
    lines.push(`${quotaBar(barUnits, 400)} ${percent}% used`);
  }
  lines.push(`Used this month: ${formatKimiCurrency(info.monthlyUsedCents, info.currency)}`);
  lines.push(
    `Monthly limit: ${hasMonthlyLimit ? formatKimiCurrency(info.monthlyChargeLimitCents, info.currency) : "Unlimited"}`,
  );
  lines.push(`Balance: ${formatKimiCurrency(info.balanceCents, info.currency)}`);
  return lines;
}

// Quota model (upstream kimi-code #3787): per-window used ratios under
// `usages` (`limit_5h`, `limit_7d`, `limit_month_total`, `limit_month_code`)
// win over the legacy `usage` / `limits` rows when present.
export interface KimiQuotaEntry {
  usedRatio: number;
  resetTime?: string;
}

const QUOTA_WINDOWS = [
  ["limit_5h", "5h limit"],
  ["limit_7d", "Weekly limit"],
  ["limit_month_total", "Monthly limit"],
] as const;

const QUOTA_MONTH_CODE_KEY = "limit_month_code";

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampRatio(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function toRatio(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? clampRatio(value) : undefined;
  }
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? clampRatio(parsed) : undefined;
}

function parseQuotaEntry(value: unknown): KimiQuotaEntry | undefined {
  if (!isRecordValue(value)) return undefined;
  const usedRatio = toRatio(value.used_ratio);
  if (usedRatio === undefined) return undefined;
  const resetTime = toStringValue(value.reset_time);
  return {
    usedRatio,
    ...(resetTime ? { resetTime } : {}),
  };
}

export function parseKimiQuotaWindows(payload: unknown): Map<string, KimiQuotaEntry> {
  const windows = new Map<string, KimiQuotaEntry>();
  if (!isRecordValue(payload) || !isRecordValue(payload.usages)) return windows;
  for (const key of [...QUOTA_WINDOWS.map(([key]) => key), QUOTA_MONTH_CODE_KEY]) {
    const entry = parseQuotaEntry(payload.usages[key]);
    if (entry) windows.set(key, entry);
  }
  return windows;
}

function formatQuotaRow(label: string, entry: KimiQuotaEntry, options: UsageFormatOptions): string {
  const percent = Math.min(100, Math.max(0, Math.round(clampRatio(entry.usedRatio) * 100)));
  const lines = [label, `${quotaBar(entry.usedRatio * 100, 100)} ${percent}% used`];
  const reset = formatResetLine(entry.resetTime, options);
  if (reset) lines.push(reset);
  return lines.join("\n");
}

// `code` is the code-typed share of the monthly total; `kimi` is the remainder
// (mirrors upstream monthlyBreakdown in usage-format.ts / planUsage.ts).
function formatMonthlyBreakdown(
  total: KimiQuotaEntry,
  windows: Map<string, KimiQuotaEntry>,
): string {
  const codeRatio = clampRatio(windows.get(QUOTA_MONTH_CODE_KEY)?.usedRatio ?? 0);
  const kimiRatio = clampRatio(Math.round((total.usedRatio - codeRatio) * 1e6) / 1e6);
  const kimiPercent = Math.round(kimiRatio * 100);
  const codePercent = Math.round(codeRatio * 100);
  return `kimi ${kimiPercent}% · code ${codePercent}%`;
}

export function parseUsageRow(value: unknown, fallbackLabel: string): UsageRow | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const limit = toNumber(record.limit);
  const usedValue = toNumber(record.used);
  const remaining = toNumber(record.remaining);
  const used = usedValue ?? (limit !== null && remaining !== null ? limit - remaining : null);
  if (limit === null && used === null) return null;
  return {
    label: String(record.name || record.title || fallbackLabel),
    used: used ?? 0,
    limit: limit ?? 0,
    ...(getResetTime(record) ? { resetTime: getResetTime(record) } : {}),
  };
}

export function parseUsageSummary(payload: unknown, options: UsageFormatOptions = {}): string {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return "Usage: unavailable";
  }

  const record = payload as Record<string, unknown>;
  const lines: string[] = [];

  const quotaWindows = parseKimiQuotaWindows(record);
  // A code-split entry without a monthly total renders no row of its own; it
  // only feeds the breakdown line, so it must not suppress the legacy rows.
  const hasQuotaRows = QUOTA_WINDOWS.some(([key]) => quotaWindows.has(key));
  if (hasQuotaRows) {
    for (const [key, label] of QUOTA_WINDOWS) {
      const entry = quotaWindows.get(key);
      if (!entry) continue;
      if (lines.length > 0) lines.push("");
      lines.push(...formatQuotaRow(label, entry, options).split("\n"));
      if (key === "limit_month_total") lines.push(formatMonthlyBreakdown(entry, quotaWindows));
    }
  }

  const summary = hasQuotaRows ? null : parseUsageRow(record.usage, "Current week");
  if (summary)
    lines.push(formatUsageRow({ ...summary, label: normalizeUsageLabel(summary.label) }, options));

  if (!hasQuotaRows && Array.isArray(record.limits)) {
    for (const [index, item] of record.limits.entries()) {
      const itemRecord = isRecordValue(item) ? item : undefined;
      const detail = itemRecord ? (itemRecord.detail ?? itemRecord) : item;
      const fallbackLabel = itemRecord
        ? formatWindowLabel(
            itemRecord.window,
            index === 0 ? "Current 5h window" : `Limit #${index + 1}`,
          )
        : index === 0
          ? "Current 5h window"
          : `Limit #${index + 1}`;
      const row = parseUsageRow(detail, fallbackLabel);
      if (row) {
        if (lines.length > 0) lines.push("");
        lines.push(formatUsageRow(row, options));
      }
    }
  }

  const extraUsage = parseKimiBoosterWallet(record.boosterWallet);
  if (extraUsage) {
    if (lines.length > 0) lines.push("");
    lines.push(...formatExtraUsage(extraUsage));
  }

  while (lines.at(-1) === "") lines.pop();
  return lines.length === 0 ? "Usage: no usage data" : lines.join("\n");
}

function normalizeUsageLabel(label: string): string {
  return /weekly|week/i.test(label) ? "Current week" : label;
}

function formatWindowLabel(value: unknown, fallbackLabel: string): string {
  if (!isRecordValue(value)) return fallbackLabel;
  const duration = toNumber(value.duration);
  const unit = String(value.timeUnit ?? value.time_unit ?? "").toUpperCase();
  if (!duration || !unit) return fallbackLabel;

  const minutes = unit.includes("HOUR")
    ? duration * 60
    : unit.includes("MINUTE")
      ? duration
      : undefined;
  if (unit.includes("WEEK")) return `Current ${duration}w window`;
  if (unit.includes("DAY")) return `Current ${duration}d window`;
  if (!minutes) return fallbackLabel;
  if (minutes % 60 === 0) return `Current ${minutes / 60}h window`;
  return `Current ${minutes}m window`;
}

function windowSpanSeconds(value: unknown): number | undefined {
  if (!isRecordValue(value)) return undefined;
  const duration = toNumber(value.duration);
  const unit = String(value.timeUnit ?? value.time_unit ?? "").toUpperCase();
  if (!duration || duration <= 0 || !unit) return undefined;
  if (unit.includes("WEEK")) return duration * 7 * 86_400;
  if (unit.includes("DAY")) return duration * 86_400;
  if (unit.includes("HOUR")) return duration * 3_600;
  if (unit.includes("MINUTE")) return duration * 60;
  return undefined;
}

export function formatUsageRow(row: UsageRow, options: UsageFormatOptions = {}): string {
  if (row.limit <= 0) return `${row.label}\n${row.used} used`;
  const used = Math.max(0, Math.min(row.used, row.limit));
  const percent = Math.round((used / row.limit) * 100);
  const lines = [row.label, `${quotaBar(used, row.limit)} ${percent}% used`];
  const reset = formatResetLine(row.resetTime, options);
  if (reset) lines.push(reset);
  return lines.join("\n");
}

function formatResetLine(value: unknown, options: UsageFormatOptions = {}): string | null {
  const text = toStringValue(value);
  if (!text) return null;
  const date = parseDate(text);
  if (!date) return null;
  const now = options.now ?? new Date();
  if (date.getTime() <= now.getTime()) return "Reset";
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  return `Resets ${formatResetDate(date, now, timeZone)}`;
}

export function formatResetTime(value: unknown, options: UsageFormatOptions = {}): string | null {
  const text = toStringValue(value);
  if (!text) return null;
  const date = parseDate(text);
  if (!date) return null;

  const now = options.now ?? new Date();
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  return formatResetDate(date, now, timeZone);
}

function formatResetDate(date: Date, now: Date, timeZone: string): string {
  const sameDay = datePart(date, timeZone) === datePart(now, timeZone);
  const time = formatTime(date, timeZone);
  const prefix = sameDay ? "" : `${formatMonthDay(date, timeZone)} at `;
  return `${prefix}${time} (${timeZone})`;
}

function parseDate(value: string): Date | null {
  const timestamp = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  const date = Number.isFinite(timestamp)
    ? new Date(timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp)
    : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function datePart(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    day: "2-digit",
    month: "2-digit",
    timeZone,
    year: "numeric",
  }).format(date);
}

function formatMonthDay(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    month: "short",
    timeZone,
  }).format(date);
}

function formatTime(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    hour12: true,
    minute: "2-digit",
    timeZone,
  }).formatToParts(date);
  const hour = parts.find((part) => part.type === "hour")?.value ?? "";
  const minute = parts.find((part) => part.type === "minute")?.value ?? "";
  const dayPeriod = parts.find((part) => part.type === "dayPeriod")?.value.toLowerCase() ?? "";
  return `${hour}:${minute}${dayPeriod}`;
}

function quotaBar(used: number, limit: number): string {
  const width = 50;
  const ratio = Math.max(0, Math.min(1, used / limit));
  const filled = Math.floor(ratio * width);
  const partial = partialBlock(ratio * width - filled);
  const empty = width - filled - (partial ? 1 : 0);
  return `${"█".repeat(filled)}${partial}${" ".repeat(Math.max(0, empty))}`;
}

function partialBlock(value: number): string {
  if (value < 0.125) return "";
  if (value < 0.25) return "▏";
  if (value < 0.375) return "▎";
  if (value < 0.5) return "▍";
  if (value < 0.625) return "▌";
  if (value < 0.75) return "▋";
  if (value < 0.875) return "▊";
  return "▉";
}

export function buildKimiUsageUrl(baseUrl = getBaseUrl("openai")): string {
  return `${normalizeKimiBaseV1(baseUrl)}/usages`;
}

export interface KimiUserInfo {
  userId: string;
  nickname: string;
  userLevel: number;
  userLevelName: string;
  email?: string;
  /**
   * Plan generation from the managed /me profile (upstream #3921). The monthly
   * kimi/code quota split only exists on newer goods versions.
   */
  goodsVersion?: number;
}

export function parseKimiUserInfo(payload: unknown): KimiUserInfo | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const userId = toStringValue(record.user_id);
  if (!userId) return null;
  const email = toStringValue(record.email);
  const goodsVersion = toOptionalNumber(record.goods_version);
  return {
    userId,
    nickname: toStringValue(record.nickname) ?? "",
    userLevel: toNumber(record.user_level) ?? 0,
    userLevelName: toStringValue(record.user_level_name)?.trim() ?? "",
    ...(email ? { email } : {}),
    ...(goodsVersion !== null ? { goodsVersion } : {}),
  };
}

export function formatKimiUserInfo(info: KimiUserInfo): string {
  const parts = [info.nickname || info.userId];
  const hasGoodsVersion =
    info.goodsVersion !== undefined && Number.isInteger(info.goodsVersion) && info.goodsVersion > 0;
  const planVersion = hasGoodsVersion ? `v${info.goodsVersion}` : null;
  if (info.userLevelName) {
    const details: string[] = [];
    if (info.userLevel > 0) details.push(`Lv ${info.userLevel}`);
    if (planVersion) details.push(planVersion);
    parts.push(
      details.length > 0 ? `${info.userLevelName} (${details.join(", ")})` : info.userLevelName,
    );
  } else if (planVersion) {
    parts.push(`plan ${planVersion}`);
  }
  if (info.email) parts.push(info.email);
  return parts.join(" · ");
}

export function buildKimiUserInfoUrl(baseUrl = getBaseUrl("openai")): string {
  return `${normalizeKimiBaseV1(baseUrl)}/me`;
}

// =============================================================================
// Magpie auth.usage mapping
// =============================================================================

export interface KimiUsageWindow {
  name: string;
  /** Percent used (0-100+). Omitted for prepaid wallets with no total. */
  used?: number;
  resetsAt?: string;
  resetSecs?: number;
  /** Window length in seconds. */
  span?: number;
  /** Rendered multi-line row (same text the Pi /kimi-settings panel shows). */
  display?: string;
  amount?: number;
  limit?: number;
  unit?: string;
  aside?: boolean;
  credits?: boolean;
  balance?: number;
  balanceText?: string;
  marker?: number;
}

export interface KimiAuthUsage {
  plan?: string;
  user?: string;
  balance?: string;
  error?: string;
  signIn?: "expired" | "kept" | "renewed";
  windows: KimiUsageWindow[];
  /** Pi-compatible rendered summary (parseUsageSummary). */
  summary: string;
  account?: KimiUserInfo;
}

function resetFields(
  resetTime: string | undefined,
  now: Date,
): { resetsAt?: string; resetSecs?: number } {
  if (!resetTime) return {};
  const date = parseDate(resetTime);
  if (!date) return {};
  return {
    resetsAt: date.toISOString(),
    resetSecs: Math.max(0, Math.round((date.getTime() - now.getTime()) / 1000)),
  };
}

function usageRowToWindow(row: UsageRow, span: number | undefined, options: UsageFormatOptions) {
  const used =
    row.limit > 0 ? (Math.max(0, Math.min(row.used, row.limit)) / row.limit) * 100 : undefined;
  return {
    name: row.label,
    ...(used !== undefined ? { used } : {}),
    amount: row.used,
    limit: row.limit,
    ...resetFields(row.resetTime, options.now ?? new Date()),
    ...(span !== undefined ? { span } : {}),
    display: formatUsageRow(row, options),
  } satisfies KimiUsageWindow;
}

export function buildKimiAuthUsage(
  usagesPayload: unknown,
  mePayload?: unknown,
  options: UsageFormatOptions = {},
): KimiAuthUsage {
  const now = options.now ?? new Date();
  const windows: KimiUsageWindow[] = [];
  let balance: string | undefined;

  if (isRecordValue(usagesPayload)) {
    const quotaWindows = parseKimiQuotaWindows(usagesPayload);
    const hasQuotaRows = QUOTA_WINDOWS.some(([key]) => quotaWindows.has(key));
    if (hasQuotaRows) {
      for (const [key, label] of QUOTA_WINDOWS) {
        const entry = quotaWindows.get(key);
        if (!entry) continue;
        const rowText = formatQuotaRow(label, entry, options);
        const span = key === "limit_5h" ? 5 * 3_600 : key === "limit_7d" ? 7 * 86_400 : undefined;
        windows.push({
          name: label,
          used: entry.usedRatio * 100,
          ...resetFields(entry.resetTime, now),
          ...(span !== undefined ? { span } : {}),
          display:
            key === "limit_month_total"
              ? `${rowText}\n${formatMonthlyBreakdown(entry, quotaWindows)}`
              : rowText,
        });
      }
    } else {
      const summary = parseUsageRow(usagesPayload.usage, "Current week");
      if (summary) {
        windows.push(
          usageRowToWindow({ ...summary, label: normalizeUsageLabel(summary.label) }, undefined, {
            ...options,
            now,
          }),
        );
      }
      if (Array.isArray(usagesPayload.limits)) {
        for (const [index, item] of usagesPayload.limits.entries()) {
          const itemRecord = isRecordValue(item) ? item : undefined;
          const detail = itemRecord ? (itemRecord.detail ?? itemRecord) : item;
          const fallbackLabel = itemRecord
            ? formatWindowLabel(
                itemRecord.window,
                index === 0 ? "Current 5h window" : `Limit #${index + 1}`,
              )
            : index === 0
              ? "Current 5h window"
              : `Limit #${index + 1}`;
          const row = parseUsageRow(detail, fallbackLabel);
          if (row) {
            windows.push(
              usageRowToWindow(row, windowSpanSeconds(itemRecord?.window), { ...options, now }),
            );
          }
        }
      }
    }

    const booster = parseKimiBoosterWallet(usagesPayload.boosterWallet);
    if (booster) {
      const hasMonthlyLimit =
        booster.monthlyChargeLimitEnabled && booster.monthlyChargeLimitCents > 0n;
      const balanceText = `Balance: ${formatKimiCurrency(booster.balanceCents, booster.currency)}`;
      balance = formatKimiCurrency(booster.balanceCents, booster.currency);
      const walletWindow: KimiUsageWindow = {
        name: "Extra Usage",
        unit: booster.currency,
        balance: Number(booster.balanceCents) / 100,
        balanceText,
        aside: true,
        credits: true,
        display: formatExtraUsage(booster).join("\n"),
      };
      if (hasMonthlyLimit) {
        const usedCents =
          booster.monthlyUsedCents < booster.monthlyChargeLimitCents
            ? booster.monthlyUsedCents
            : booster.monthlyChargeLimitCents;
        walletWindow.used = Number((usedCents * 10_000n) / booster.monthlyChargeLimitCents) / 100;
        walletWindow.amount = Number(booster.monthlyUsedCents) / 100;
        walletWindow.limit = Number(booster.monthlyChargeLimitCents) / 100;
      }
      windows.push(walletWindow);
    }
  }

  const account = parseKimiUserInfo(mePayload);
  return {
    ...(account
      ? {
          account,
          user: account.nickname || account.userId,
          ...(account.userLevelName ? { plan: account.userLevelName } : {}),
        }
      : {}),
    ...(balance ? { balance } : {}),
    windows,
    summary: parseUsageSummary(usagesPayload, { ...options, now }),
  };
}

// =============================================================================
// HTTP fetchers (host-neutral; token + refresh are injected)
// =============================================================================

export interface KimiUsageRequestOptions extends UsageFormatOptions {
  region?: KimiRegion;
  protocol?: KimiWireProtocol;
  baseUrl?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
  refresh?: (currentToken: string, signal?: AbortSignal) => Promise<string | null>;
  refreshAccessToken?: (currentToken: string, signal?: AbortSignal) => Promise<string | null>;
  refreshOnUnauthorized?: boolean;
  /**
   * Optional token set used for sidecar-coordinated refresh via oauth-core.ts
   * when no explicit refresh callback is supplied.
   */
  credentials?: KimiTokenSet;
}

export interface KimiSnapshotOptions extends KimiUsageRequestOptions {
  token?: string;
}

export type FetchUsageWindowsOptions = KimiUsageRequestOptions;

interface KimiEndpointResult {
  payload?: unknown;
  summary: string;
  error?: string;
  signIn?: "expired" | "renewed";
}

function resolveKimiUsageBaseUrl(options: KimiUsageRequestOptions): string {
  const env = options.env ?? process.env;
  const explicit = options.baseUrl?.trim() || env.KIMI_CODE_BASE_URL || env.KIMI_BASE_URL;
  return (
    explicit?.trim() ||
    getDefaultBaseUrl(options.protocol ?? "openai", options.region ?? currentKimiRegion())
  );
}

async function refreshUsageToken(
  currentToken: string,
  options: KimiUsageRequestOptions,
  signal: AbortSignal,
): Promise<{ token: string | null; renewed: boolean; expired: boolean }> {
  const customRefresh = options.refresh ?? options.refreshAccessToken;
  try {
    if (customRefresh) {
      const next = await customRefresh(currentToken, signal);
      return { token: next || null, renewed: !!next && next !== currentToken, expired: false };
    }
    if (options.credentials) {
      const result = await refreshSidecarAndPeerRecover(
        { ...options.credentials, access: currentToken },
        { signal, env: options.env, region: options.region },
      );
      if (result && result.access !== currentToken) {
        return { token: result.access, renewed: true, expired: false };
      }
      return { token: null, renewed: false, expired: !result };
    }
    return { token: null, renewed: false, expired: false };
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    return { token: null, renewed: false, expired: error instanceof KimiLoginRequiredError };
  }
}

async function fetchKimiEndpoint(
  prefix: string,
  path: "/usages" | "/me",
  token: string | undefined,
  options: KimiUsageRequestOptions,
  summarize: (payload: unknown) => string,
): Promise<KimiEndpointResult> {
  if (!token) {
    return {
      summary: `${prefix}: missing credentials. Run /login kimi-coding.`,
      error: "missing credentials",
      signIn: "expired",
    };
  }

  const url = `${normalizeKimiBaseV1(resolveKimiUsageBaseUrl(options))}${path}`;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  const request = (bearer: string) =>
    fetchImpl(url, {
      method: "GET",
      headers: {
        ...getKimiProviderHeaders(options.env),
        ...options.headers,
        Authorization: `Bearer ${bearer}`,
      },
      signal,
    });

  let renewed = false;
  let refreshExpired = false;
  try {
    let response = await request(token);
    if (response.status === 401 && options.refreshOnUnauthorized !== false) {
      const refreshed = await refreshUsageToken(token, options, signal);
      renewed = refreshed.renewed;
      refreshExpired = refreshed.expired;
      if (refreshed.token) response = await request(refreshed.token);
    }
    if (!response.ok) {
      const message = `${prefix}: fetch failed (${response.status})`;
      return {
        summary: message,
        error: message,
        signIn: response.status === 401 || refreshExpired ? "expired" : undefined,
      };
    }
    const payload = (await response.json()) as unknown;
    return {
      payload,
      summary: summarize(payload),
      ...(renewed ? { signIn: "renewed" as const } : {}),
    };
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    const message = error instanceof Error ? error.message : String(error);
    return {
      summary: `${prefix}: fetch failed (${message})`,
      error: `${prefix}: fetch failed (${message})`,
      ...(error instanceof KimiLoginRequiredError ? { signIn: "expired" as const } : {}),
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchKimiUsageSnapshot(
  options: KimiSnapshotOptions = {},
): Promise<KimiUsageSnapshot> {
  return fetchKimiEndpoint("Usage", "/usages", options.token, options, (payload) =>
    parseUsageSummary(payload, options),
  );
}

export async function fetchKimiUserInfoSnapshot(
  options: KimiSnapshotOptions = {},
): Promise<KimiUsageSnapshot> {
  return fetchKimiEndpoint("Account", "/me", options.token, options, (payload) => {
    const info = parseKimiUserInfo(payload);
    return info ? formatKimiUserInfo(info) : "Account: malformed response";
  });
}

/**
 * Fetches /v1/usages and /v1/me for `token` and returns Magpie's auth.usage
 * shape (windows, plan, user, balance, signIn) plus the Pi text summary.
 */
export async function fetchUsageWindows(
  token: string,
  options: FetchUsageWindowsOptions = {},
): Promise<KimiAuthUsage> {
  const [usageResult, meResult] = await Promise.all([
    fetchKimiEndpoint("Usage", "/usages", token, options, (payload) =>
      parseUsageSummary(payload, options),
    ),
    fetchKimiEndpoint("Account", "/me", token, options, (payload) => {
      const info = parseKimiUserInfo(payload);
      return info ? formatKimiUserInfo(info) : "Account: malformed response";
    }),
  ]);
  const usage = buildKimiAuthUsage(usageResult.payload, meResult.payload, options);
  const error =
    usageResult.error ?? (usageResult.payload === undefined ? meResult.error : undefined);
  const signIn = usageResult.signIn ?? meResult.signIn;
  // Keep actionable endpoint failures (missing credentials, HTTP status)
  // instead of the generic "Usage: unavailable" fallback for empty payloads.
  const summary =
    usageResult.payload === undefined && usageResult.error ? usageResult.summary : usage.summary;
  return {
    ...usage,
    summary,
    ...(error ? { error } : {}),
    ...(signIn ? { signIn } : {}),
  };
}
