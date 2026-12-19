# Kimi Code provider for Magpie

[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

> **Native Magpie provider plugin for Kimi Code — use K3, K2.8 Code, and HighSpeed models with your Kimi Code Plan.**
>
> Provider id: `kimi-coding`. OAuth shared login with the `kimi-code` CLI, Responses API support, and Kimi-native request shaping.
>
> Ported from [`pi-provider-kimi-code`](https://github.com/Leechael/pi-provider-kimi-code) by Leechael.

## What it provides

- **OAuth shared login with the `kimi-code` CLI.** Reuse an existing `kimi-code` login, or sync the plugin's OAuth login back to `kimi-code` so both stay authenticated.
- **API key login.** `sk-kimi-...` keys as an alternative to OAuth, entered once at `magpie plugin login kimi-coding` and stored by Magpie as the account credential.
- **Official model catalog discovery.** Models, context windows, and advertised thinking efforts come from Kimi's catalog (`/coding/v1/models`) for your account; cached/static fallbacks keep the provider usable when discovery is unavailable.
- **Kimi Files API uploads.** Large inline images and videos are uploaded and referenced as `ms://` instead of huge base64 payloads; an inline media budget drops oversized leftovers with placeholders.
- **Region switching.** Managed endpoints follow the account's region (`mainland-cn` on kimi.com, `global` on kimi.ai) across API, OAuth, and login, so a kimi.ai account no longer dies with a 401 against the default `.com` endpoints.
- **Kimi-native request shaping.** Tool schema `$defs` dedup (Moonshot rejects per-tool schemas over 15 KB), thinking/effort parameter mapping, empty-response suppression, and Kimi identity headers.

## Install

```bash
magpie plugin add github:G0-0000/magpie-provider-kimi-code
```

Or load a local checkout without installing:

```bash
magpie plugin add /path/to/magpie-provider-kimi-code
```

No build step — the package ships TypeScript sources and Magpie loads the plugin entry (`index.ts`) directly.

## Options

Options arrive as plain JSON; unset keys use the built-in defaults below (the plugin applies defaults in code, so `magpie plugin options` only needs the keys you want to change).

| Option                 | Default            | Values                                                |
| ---------------------- | ------------------ | ----------------------------------------------------- |
| `protocol`             | `responses`        | `responses` \| `openai` \| `anthropic`                |
| `region`               | `auto`             | `auto` \| `mainland-cn` \| `global`                   |
| `uploadThresholdBytes` | `1048576`          | positive integer (bytes)                              |
| `thinkingKeep`         | `all`              | `all` \| `last` \| `none` \| `null`                   |
| `cacheRetention`       | `short`            | `none` \| `short` \| `long`                           |
| `contextWindow`        | `262144`           | positive integer (tokens)                             |
| `maxTokens`            | `32000`            | positive integer (tokens)                             |
| `input`                | `["text","image"]` | non-empty list of `text`/`image`/`video`              |
| `reasoning`            | `true`             | boolean                                               |
| `generation`           | `{}`               | `{ temperature?, topP?, maxCompletionTokens? }`       |
| `customHeaders`        | `{}`               | header-name → string (reserved Kimi headers rejected) |

The wire protocol selects the AI SDK package Magpie loads: `responses` → `@ai-sdk/openai`, `openai` → `@ai-sdk/openai-compatible`, `anthropic` → `@ai-sdk/anthropic`.

### Examples

Use the OpenAI Chat Completions dialect instead of Responses:

```bash
magpie plugin options magpie-provider-kimi-code protocol=openai
```

Pin the managed region instead of following the account default:

```bash
magpie plugin options magpie-provider-kimi-code region=global
```

Unknown keys, wrong types, reserved headers, and invalid enum values fail loudly with the offending key path.

## Authentication

- **Device-code OAuth.** `magpie plugin login kimi-coding` starts the RFC 8628 device flow; the verification URL is always printed, so a blocked browser auto-open is not fatal. The login prompt also offers a region choice (`auto` / `mainland-cn` / `global`).
- **Credential reuse.** An existing `kimi-code` CLI login (`~/.kimi-code/credentials/kimi-code.json`) is detected and reused; refreshed tokens are written back so both stay signed in. Set `KIMI_CODE_HOME` if the CLI home lives elsewhere.
- **Refresh.** Magpie holds the account renewal lock and persists refreshed tokens itself; the plugin additionally discovers the latest model catalog on refresh.
- **API key.** Choose "Kimi Code API key" at `magpie plugin login kimi-coding` for key-based access; there is no environment-variable fallback — the key must go through login so Magpie stores it as the account credential.
- **Usage display.** The plugin implements the `auth.usage` hook: Kimi quota windows, booster balance, and account metadata appear in Magpie's account UI.

## Region selection

Kimi runs two managed sides: `api.kimi.com` / `auth.kimi.com` (mainland China) and `api.kimi.ai` / `auth.kimi.ai` (global). Precedence, lowest to highest:

1. Built-in default (`mainland-cn`)
2. `KIMI_CODE_REGION` env var (`mainland-cn` or `global`)
3. The `region` plugin option (`auto` follows the account's login region)
4. The account's own login region (stored with the credential) — always wins

`KIMI_CODE_BASE_URL` / `KIMI_BASE_URL` overrides always win over managed endpoints. Unknown values fall back to `mainland-cn`.

## Common environment variables

- `KIMI_CODE_REGION` — `mainland-cn` (default) or `global`.
- `KIMI_CODE_PROTOCOL` — fallback wire protocol when the `protocol` option is unset.
- `KIMI_CODE_BASE_URL` / `KIMI_BASE_URL` — full base-URL override.

The full list (upload tuning, generation overrides, model metadata overrides, diagnostics) lives in [docs/ENV.md](docs/ENV.md).

## Notes

### Provenance

This package is the native Magpie provider port of the Pi extension [`pi-provider-kimi-code`](https://github.com/Leechael/pi-provider-kimi-code) by [Leechael](https://github.com/Leechael). The OAuth core, model discovery, payload shaping, and usage parsing were adapted from the Pi extension with the Pi runtime layer replaced by Magpie's native plugin API. The OAuth flow is derived from the public implementation in the open-source Kimi Code repository.

### Cache behavior

Kimi's cache is content-based and keyed purely by prompt prefix. `prompt_cache_key`, Anthropic `cache_control` markers, and device-id headers are ignored. Switching models or thinking effort invalidates the existing context cache — start a new session when switching to avoid re-prefilling a long conversation. See [docs/caching.md](docs/caching.md).

### Troubleshooting

- **401 right after login** — region mismatch. Accounts registered on the kimi.ai side must use `region=global` (or `KIMI_CODE_REGION=global`).
- **"Access denied" or subscription errors** — the Moonshot account needs an active Kimi Code Plan; re-run `magpie plugin login kimi-coding` to refresh credentials.
- **Large images fail with a payload error** — images over `uploadThresholdBytes` go through Kimi's Files API as `ms://`; a per-request inline media budget drops oversized inline media with `[image omitted: dropped to fit the request media budget]`-style placeholders.
- **Proxy issues** — Magpie uses Node's `fetch` / undici stack, which handles `http_proxy` / `https_proxy` / `all_proxy` differently from `curl`. Check the proxy variables in the Magpie process's environment.

### Is this affiliated with Moonshot AI?

No. This is an independent plugin. Not affiliated with or endorsed by Moonshot AI.

## References

- Source: [github.com/G0-0000/magpie-provider-kimi-code](https://github.com/G0-0000/magpie-provider-kimi-code)
- Upstream Pi extension: [github.com/Leechael/pi-provider-kimi-code](https://github.com/Leechael/pi-provider-kimi-code)
- Environment variables: [docs/ENV.md](docs/ENV.md)
- Cache behavior: [docs/caching.md](docs/caching.md)

## License

MIT
