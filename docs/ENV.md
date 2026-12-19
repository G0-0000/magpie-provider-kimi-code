# Environment Variables

## Authentication

| Variable         | Description                                                                                                                                                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KIMI_SHARE_DIR` | Override the `kimi-code` share directory used to look up an existing OAuth credential at `<dir>/credentials/kimi-code.json`. Default: `~/.kimi`. Mirrors upstream `kimi-code`. Read-only — this plugin never writes to that file. |

There is no `KIMI_API_KEY` environment variable: API keys are entered once at `magpie plugin login kimi-coding` (choose "Kimi Code API key") and stored by Magpie as the account credential.

## Endpoint / protocol

| Variable                   | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `KIMI_CODE_BASE_URL`       | Override the default API base URL. The default depends on the protocol (see `KIMI_CODE_PROTOCOL`).                                                                                                                                                                                                                                                                                                                                                                                               |
| `KIMI_BASE_URL`            | Alias for `KIMI_CODE_BASE_URL`. Accepted for compatibility with upstream `kimi-code`, which uses this name. `KIMI_CODE_BASE_URL` wins if both are set.                                                                                                                                                                                                                                                                                                                                           |
| `KIMI_CODE_REGION`         | Select the managed region when you have not set an explicit base URL: `mainland-cn` (default; `api.kimi.com` / `auth.kimi.com`) or `global` (`api.kimi.ai` / `auth.kimi.ai`). Set `global` when your account lives on the kimi.ai side — a global OAuth session or API key against the default `.com` endpoints fails with 401. `KIMI_CODE_BASE_URL` / `KIMI_CODE_OAUTH_HOST` overrides still win. Unknown values fall back to `mainland-cn`. The `region` plugin option wins over this env var. |
| `KIMI_CODE_OAUTH_HOST`     | Override the OAuth host.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `KIMI_OAUTH_HOST`          | Fallback OAuth host override for compatibility.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `KIMI_CODE_PROTOCOL`       | Fallback wire protocol when the `protocol` option is unset. Supported values: `responses` (default), `openai`, or `anthropic`; any other value is ignored and the default applies. `responses` → OpenAI Responses via `/coding/v1/responses`; `openai` → Chat Completions via `/coding/v1/chat/completions`; `anthropic` → Messages via `/coding/v1/messages`. An explicit per-model protocol returned by `/models` takes precedence. `/models` reports Responses as `"response"`.               |
| `KIMI_CODE_CUSTOM_HEADERS` | Newline-separated `Name: Value` headers added to model, file, usage, search, fetch, and datasource requests. Identity, authorization, content negotiation, and `X-Msh-*` names are reserved and ignored here.                                                                                                                                                                                                                                                                                    |
| `KIMI_DATASOURCE_API_URL`  | Override the datasource tools endpoint. Defaults to `${KIMI_CODE_BASE_URL}/tools` after normal `/v1` base URL derivation.                                                                                                                                                                                                                                                                                                                                                                        |

## Uploads

| Variable                           | Description                                                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `KIMI_CODE_UPLOAD_THRESHOLD_BYTES` | Minimum image size (in bytes) before uploading to Kimi's `/v1/files` endpoint as an `ms://` reference instead of inlining base64. Default: `1048576` (1 MB). |

## Model identity overrides

These mirror the same-name environment variables in upstream `kimi-code`. When set they apply _after_ server-side discovery, so a user-provided override always wins over `/v1/models` metadata.

| Variable                      | Description                                                                                                                                                                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KIMI_MODEL_NAME`             | Override the wire model id sent to the server and the human-readable model name shown in Magpie. Useful for pointing the plugin at a non-default model variant exposed by the same Coding endpoint.                                                                                   |
| `KIMI_MODEL_MAX_CONTEXT_SIZE` | Override the model's advertised context window (in tokens). Useful when a server-side rollout exceeds what `/v1/models` reports. Non-positive / non-numeric values are ignored.                                                                                                       |
| `KIMI_MODEL_CAPABILITIES`     | Comma-separated capability flags. Recognized tokens: `thinking`, `always_thinking`, `image_in`. `thinking` enables toggleable reasoning, `always_thinking` forces thinking on, and `image_in` enables image input. Tokens not in this list are ignored. Example: `thinking,image_in`. |

## Generation overrides

| Variable                           | Description                                                                                                                                                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `KIMI_MODEL_TEMPERATURE`           | Force temperature on outbound requests. Sent only when set; otherwise `temperature` is omitted from the payload, matching the official `kimi-code` client (the old pin-to-`1` behavior for K2.7 is gone — K2.8 accepts configured values). |
| `KIMI_MODEL_TOP_P`                 | Force top-p on outbound requests. Sent only when set; otherwise `top_p` is omitted from the payload, matching the official `kimi-code` client (the old pin-to-`0.95` behavior for K2.7 is gone).                                           |
| `KIMI_MODEL_MAX_COMPLETION_TOKENS` | Cap max completion tokens on outbound requests. Sent only when set; caller-provided caps remain, subject to this configured maximum.                                                                                                       |
| `KIMI_MODEL_THINKING_KEEP`         | When thinking is enabled, forwarded verbatim as top-level `thinking.keep`. Moonshot-specific switch for preserving thinking content across turns (e.g. `"all"`). Has no effect when reasoning is off. Mirrors upstream `kimi-code`.        |

## Diagnostics

| Variable          | Description                                                                        |
| ----------------- | ---------------------------------------------------------------------------------- |
| `KIMI_CODE_DEBUG` | Set to `1` to print provider-side debug logs (request metadata, file upload logs). |

## Legacy cache-retention variable

The payload layer still honors the legacy `PI_CACHE_RETENTION` knob (the variable name is kept for compatibility):

| Variable             | Description                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PI_CACHE_RETENTION` | Prompt-cache knob. When set to `none`, the plugin skips `prompt_cache_key` injection on every request so Kimi's native session cache stays off. Any other value (unset / `short` / `long`) keeps caching on. Per the measurements in [caching.md](caching.md), the knob is effectively inert — the actual cache decision is content-hash based and unaffected. |
