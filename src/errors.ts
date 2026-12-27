// Kimi error-message classification, mirroring upstream kimi-code #4477 /
// #4703 / #6838 / #7269. Official code classifies a decoded SDK object
// (numeric status + nested error.message). Callers here may see either a
// flattened string (`401 {json}` / `401: {json}` / `401 text`) or a plain
// HTTP status + vendor body, so we peel that apart and then apply the same
// predicates.

const QUOTA_ERROR_CODE = "exceeded_current_quota_error";
// Spent Kimi plans return 403 with this phrasing (upstream #6838), not the
// 429 quota code. Applied to the isolated nested message, not the wrapper.
const KIMI_USAGE_LIMIT_MESSAGE =
  /^you(?:['’]ve| have) reached (?:your|the|kimi) (?:\(?[\w-]+\)? )*usage limit\b/i;
// Upstream #7269: the entire nested message must be this sentence. Extra
// text ("Upgrade your plan…") stays a login failure.
const KIMI_CONTEXT_LIMIT_MESSAGE = /^(?:401 )?\S+ supports only \d+[km] context\.?\s*$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === "string" ? value : undefined;
}

function collectFromErrorJson(root: Record<string, unknown>): { message: string; codes: string[] } {
  const codes: string[] = [];
  let message = "";
  let current: Record<string, unknown> | undefined = root;
  for (let depth = 0; current && depth < 3; depth++) {
    const code = readString(current, "code");
    const type = readString(current, "type");
    if (code) codes.push(code);
    if (type) codes.push(type);
    const msg = readString(current, "message");
    if (msg && !message) message = msg;
    const nested: unknown = current.error;
    current = isRecord(nested) ? nested : undefined;
  }
  return { message, codes };
}

function parseEmbeddedJson(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(text.slice(start));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseKimiFlattenedError(raw: unknown): {
  status: number | undefined;
  message: string;
  codes: string[];
  fromJson: boolean;
} {
  const text = String(raw ?? "");
  const jsonStart = text.indexOf("{");
  const prefix = jsonStart >= 0 ? text.slice(0, jsonStart) : text;
  const statusMatch = prefix.match(/\b(401|403|429)\b/);
  const status = statusMatch ? Number(statusMatch[1]) : undefined;
  const json = parseEmbeddedJson(text);
  if (json) {
    const collected = collectFromErrorJson(json);
    if (collected.message || collected.codes.length > 0) {
      return { status, message: collected.message, codes: collected.codes, fromJson: true };
    }
  }
  const stripped = text.replace(/^(?:error:\s*)?(?:401|403|429)\s*:?\s*/i, "").trim();
  return { status, message: stripped || text.trim(), codes: [], fromJson: false };
}

/**
 * Detect Kimi's structured quota error in a flattened error message
 * (status line + JSON body or plain text). Quota codes count on 429 or 403;
 * the usage-limit phrasing counts only on 403, matching upstream #6838.
 */
export function isKimiQuotaExhaustedMessage(message: unknown): boolean {
  const parsed = parseKimiFlattenedError(message);
  if (parsed.codes.includes(QUOTA_ERROR_CODE)) {
    return parsed.status === 429 || parsed.status === 403;
  }
  // Keep plain-text 429/403 bodies carrying the quota code working for Magpie's
  // stream wrapper when no structured JSON error object is present.
  if (!parsed.fromJson && parsed.message.toLowerCase().includes(QUOTA_ERROR_CODE)) {
    return parsed.status === 429 || parsed.status === 403;
  }
  return parsed.status === 403 && KIMI_USAGE_LIMIT_MESSAGE.test(parsed.message);
}

/**
 * Detect Kimi's model-window 401 ("k3-256k supports only 256K context").
 * Distinct from the membership 401 "current plan supports only kimi-k3 up
 * to 256K context", which is a permission failure rather than overflow.
 */
export function isKimiContextOverflowMessage(message: unknown): boolean {
  const parsed = parseKimiFlattenedError(message);
  if (parsed.status !== undefined && parsed.status !== 401) return false;
  return KIMI_CONTEXT_LIMIT_MESSAGE.test(parsed.message);
}

/**
 * Detect auth failures that warrant OAuth refresh or re-authentication.
 * Excludes membership permission errors and model-window 401 context overflow
 * (upstream #7269).
 */
export function isKimiAuthErrorMessage(message: unknown): boolean {
  const text = String(message ?? "").toLowerCase();
  const isMembershipPermissionError =
    text.includes("current subscription does not have access to k3") ||
    text.includes("current plan supports only kimi-k3 up to 256k context") ||
    text.includes("current subscription does not have access to kimi-for-coding-highspeed");
  if (isMembershipPermissionError) return false;
  // Model-window 401s must not trigger OAuth refresh (upstream #7269).
  if (isKimiContextOverflowMessage(message)) return false;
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

/**
 * Rewrite a raw upstream error into actionable text. Returns the input
 * unchanged when nothing applies.
 */
export function improveKimiErrorMessage(message: string): string {
  if (isKimiQuotaExhaustedMessage(message)) {
    return (
      "Kimi Code quota exceeded. This is a hard quota limit, not a " +
      "transient rate limit — retrying will keep failing until the quota " +
      "window resets. Run magpie quota to check your current usage. " +
      `Original error: ${message}`
    );
  }
  if (isKimiContextOverflowMessage(message)) {
    return (
      "This request exceeds the context window of the selected Kimi model " +
      "— not an authentication failure. Compact the session or switch to a " +
      "larger-window model. " +
      `Original error: ${message}`
    );
  }
  return message;
}
