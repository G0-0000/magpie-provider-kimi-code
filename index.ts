// Native Magpie/OpenCode provider plugin for Kimi Code (provider `kimi-coding`).
//
// Magpie invokes every exported function as a plugin; helper functions for
// tests live only on `_internal` (a plain object, which Magpie ignores).

import {
  ConfigError,
  getKimiSdkPackage,
  loadKimiNativeConfig,
  resolveKimiAccountRegion,
  resolveKimiDefaultRegion,
  resolveKimiNativeBaseUrl,
  type KimiNativeConfig,
  type KimiPluginRegion,
} from "./src/config.ts";
import { PROVIDER_ID, type KimiRegion } from "./src/constants.ts";
import {
  buildKimiProviderModels,
  discoverKimiModelMetadata,
  hasKimiModelMetadata,
  type KimiOAuthExtras,
  type KimiProviderModel,
} from "./src/models-core.ts";
import {
  KIMI_SESSION_HEADER,
  createKimiLoader,
  extractKimiRequestContext,
  getKimiAuthExtras,
  getKimiNativeHeaders,
  refreshKimiAccountTokens,
  saveKimiAccountAuth,
  toSignInExpiredError,
  type KimiNativeRuntime,
  type MagpieAuthClient,
  type MagpieAuthRecord,
} from "./src/native-fetch.ts";
import {
  loginKimiCodeCore,
  type DeviceAuthorizationPrompt,
  type KimiAuthResult,
} from "./src/oauth-core.ts";
import { fetchUsageWindows, type KimiAuthUsage } from "./src/usage-core.ts";

const REGION_PROMPT = {
  type: "select" as const,
  key: "region",
  message: "Kimi region",
  options: [
    {
      label: "Auto",
      value: "auto",
      hint: "Use the plugin region option or KIMI_CODE_REGION (default: mainland-cn)",
    },
    { label: "Mainland China", value: "mainland-cn", hint: "api.kimi.com / auth.kimi.com" },
    { label: "Global", value: "global", hint: "api.kimi.ai / auth.kimi.ai" },
  ],
};

type RegionChoice = "auto" | KimiRegion;

interface MagpiePluginInput {
  client?: MagpieAuthClient & {
    app?: {
      log?: (opts: {
        body: { service?: string; level: "info" | "warn" | "error"; message: string };
      }) => Promise<unknown>;
    };
  };
  magpie?: {
    // The boolean-switch accessor `input.magpie.options` is a host function,
    // not the plugin's own options object; the async `options.get()` object
    // accessor is the supported way to read plugins.json options.
    options?: unknown;
  };
}

interface ConfigProviderModel {
  name: string;
  id?: string;
  limit: { context: number; output: number };
  reasoning: boolean;
  tool_call: boolean;
  modalities: { input: string[]; output: string[] };
  cost: { input: number; output: number; cache_read: number; cache_write: number };
  variants: Record<string, Record<string, unknown>>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatRegionError(value: unknown): ConfigError {
  return new ConfigError(
    `Invalid Kimi region ${JSON.stringify(value)}: expected "auto", "mainland-cn", or "global".`,
    "auth.region",
  );
}

function parseRegionChoice(value: unknown, fallback: KimiPluginRegion): RegionChoice {
  if (value === undefined) return fallback;
  if (value === "auto" || value === "mainland-cn" || value === "global") return value;
  throw formatRegionError(value);
}

interface KimiOAuthSuccess {
  type: "success";
  access: string;
  refresh: string;
  expires: number;
  region: KimiRegion;
  metadata: { region: KimiRegion };
  extras?: KimiOAuthExtras;
}

function toOAuthSuccess(result: KimiAuthResult, region: KimiRegion): KimiOAuthSuccess {
  return {
    type: "success",
    access: result.access,
    refresh: result.refresh,
    expires: result.expires,
    region,
    metadata: { region },
    ...(hasKimiModelMetadata(result.extras) ? { extras: result.extras } : {}),
  };
}

function withRefreshedTokens(
  auth: MagpieAuthRecord,
  refreshed: { access: string; refresh: string; expires: number },
  region: KimiRegion,
): MagpieAuthRecord {
  return {
    ...auth,
    type: "oauth",
    access: refreshed.access,
    refresh: refreshed.refresh,
    expires: refreshed.expires,
    region,
  };
}

function toConfigProviderModels(
  models: Record<string, KimiProviderModel>,
): Record<string, ConfigProviderModel> {
  return Object.fromEntries(
    Object.values(models).map((model) => [
      model.id,
      {
        name: model.name,
        ...(model.api.id !== model.id ? { id: model.api.id } : {}),
        limit: { context: model.limit.context, output: model.limit.output },
        reasoning: model.capabilities.reasoning,
        tool_call: model.capabilities.toolcall,
        modalities: {
          input: Object.entries(model.capabilities.input)
            .filter(([, enabled]) => enabled)
            .map(([name]) => name),
          output: Object.entries(model.capabilities.output)
            .filter(([, enabled]) => enabled)
            .map(([name]) => name),
        },
        cost: {
          input: model.cost.input,
          output: model.cost.output,
          cache_read: model.cost.cache.read,
          cache_write: model.cost.cache.write,
        },
        variants: model.variants,
      },
    ]),
  );
}

function staticProviderModels(
  config: KimiNativeConfig,
  region: KimiRegion,
  env: NodeJS.ProcessEnv,
): Record<string, KimiProviderModel> {
  return buildKimiProviderModels(
    {},
    {
      config: config.model,
      protocol: config.protocol,
      region,
      baseUrl: resolveKimiNativeBaseUrl(config.protocol, region, env),
      npm: getKimiSdkPackage(config.protocol),
    },
  );
}

export const KimiCodePlugin = async (input: MagpiePluginInput = {}, options?: unknown) => {
  const env = process.env;
  // `input.magpie.options` itself is the host's boolean-switch function; only
  // its async `get()` object accessor yields the plugin's own options.
  const fromHost =
    options === undefined
      ? await ((input.magpie?.options as { get?: () => Promise<unknown> } | undefined)
          ?.get?.()
          .catch(() => undefined) ?? undefined)
      : undefined;
  const config = loadKimiNativeConfig(options ?? fromHost ?? {}, env);
  const log = (level: "info" | "warn" | "error", message: string): void => {
    void input.client?.app
      ?.log?.({
        body: { service: "kimi-coding", level, message },
      })
      ?.catch(() => {});
  };
  const runtime: KimiNativeRuntime = { client: input.client, config, env, log };

  return {
    async config(cfg: Record<string, any>) {
      cfg.provider ??= {};
      if (cfg.provider[PROVIDER_ID]) return;
      const region = resolveKimiDefaultRegion(config, env);
      const baseUrl = resolveKimiNativeBaseUrl(config.protocol, region, env);
      cfg.provider[PROVIDER_ID] = {
        name: "Kimi Code",
        npm: getKimiSdkPackage(config.protocol),
        api: baseUrl,
        models: toConfigProviderModels(staticProviderModels(config, region, env)),
      };
    },

    auth: {
      provider: PROVIDER_ID,
      methods: [
        {
          type: "oauth" as const,
          label: "Kimi Code (OAuth)",
          prompts: [REGION_PROMPT],
          async authorize(
            inputs?: Record<string, unknown>,
            authorizeOptions?: { signal?: AbortSignal },
          ) {
            const signal = authorizeOptions?.signal;
            let choice: RegionChoice;
            try {
              choice = parseRegionChoice(inputs?.region, config.region);
            } catch (error) {
              return { type: "failed" as const, error: errorMessage(error) };
            }
            const region: KimiRegion =
              choice === "auto" ? resolveKimiDefaultRegion(config, env) : choice;

            let announceUrl: ((info: DeviceAuthorizationPrompt) => void) | undefined;
            const devicePrompt = new Promise<DeviceAuthorizationPrompt>((resolve) => {
              announceUrl = resolve;
            });
            const loginPromise = loginKimiCodeCore({
              region,
              signal,
              onAuthUrl: (info) => announceUrl?.(info),
              onProgress: (message) => log("info", message),
              discoverExtras: (accessToken) =>
                discoverKimiModelMetadata(accessToken, {
                  region,
                  protocol: config.protocol,
                  baseUrl: resolveKimiNativeBaseUrl(config.protocol, region, env),
                  env,
                  signal,
                  headers: getKimiNativeHeaders(config, env),
                }),
            });
            // A cancelled device flow may reject after authorize returned and
            // without callback ever being invoked; never leak an unhandled rejection.
            loginPromise.catch(() => {});

            try {
              const started = await Promise.race([
                devicePrompt.then((info) => ({ kind: "device" as const, info })),
                loginPromise.then((result) => ({ kind: "reused" as const, result })),
              ]);
              const callback = async () => {
                try {
                  const result = await loginPromise;
                  return toOAuthSuccess(result, region);
                } catch (error) {
                  return {
                    type: "failed" as const,
                    error: errorMessage(error).slice(0, 500),
                  };
                }
              };
              if (started.kind === "reused") {
                return {
                  url: "",
                  method: "auto" as const,
                  instructions: "Reusing the existing Kimi Code CLI login on this machine.",
                  callback,
                };
              }
              return {
                url: started.info.url,
                method: "auto" as const,
                instructions: started.info.instructions,
                callback,
              };
            } catch (error) {
              return {
                type: "failed" as const,
                error: errorMessage(error).slice(0, 500),
              };
            }
          },
        },
        {
          type: "api" as const,
          label: "Kimi Code API key",
          placeholder: "sk-kimi-...",
          prompts: [REGION_PROMPT],
        },
      ],

      refreshLead: 5 * 60 * 1000,

      async refresh(auth: MagpieAuthRecord) {
        // Magpie already holds the account renewal lock here and persists the
        // returned fields itself (keeping its unsaved-write recovery intact).
        const refreshed = await refreshKimiAccountTokens(runtime, auth, { persist: false });
        if (!refreshed) return;
        return {
          access: refreshed.access,
          refresh: refreshed.refresh,
          expires: refreshed.expires,
          // Magpie merges the returned fields over the stored record; a bare
          // `extras: {}` from a failed/gated rediscovery would wipe the cached
          // model catalog, so only replace extras when they carry metadata.
          ...(refreshed.extras && hasKimiModelMetadata(refreshed.extras)
            ? { extras: refreshed.extras }
            : {}),
        };
      },

      async loader(getAuth: () => Promise<MagpieAuthRecord | undefined>) {
        return createKimiLoader(runtime, getAuth);
      },

      async usage(
        getAuth: () => Promise<MagpieAuthRecord | undefined>,
        _provider?: unknown,
        opts?: { signal?: AbortSignal },
      ): Promise<KimiAuthUsage> {
        const auth = await getAuth();
        if (!auth) {
          return {
            error: "Kimi Code is not signed in.",
            signIn: "expired",
            windows: [],
            summary: "Kimi Code: not signed in",
          };
        }
        const region = resolveKimiAccountRegion(auth, config, env);
        const baseUrl = resolveKimiNativeBaseUrl(config.protocol, region, env);
        const token = auth.type === "api" ? auth.key : auth.access;
        let currentAuth = auth;
        let refreshedTokens = false;
        const usage = await fetchUsageWindows(typeof token === "string" ? token : "", {
          region,
          protocol: config.protocol,
          baseUrl,
          headers: getKimiNativeHeaders(config, env),
          env,
          signal: opts?.signal,
          refresh: async (_currentToken, signal) => {
            const refreshed = await refreshKimiAccountTokens(runtime, currentAuth, {
              signal: signal ?? opts?.signal,
              persist: false,
              discoverModels: false,
            });
            if (refreshed) {
              currentAuth = withRefreshedTokens(currentAuth, refreshed, region);
              refreshedTokens = true;
            }
            return refreshed?.access ?? null;
          },
        });
        const account = usage.account;
        const needsAccountSave = Boolean(account?.userId && !currentAuth.accountId);
        if (refreshedTokens || needsAccountSave) {
          const metadata: Record<string, unknown> = {
            ...currentAuth.metadata,
            ...(needsAccountSave
              ? {
                  region,
                  ...(account?.email ? { email: account.email } : {}),
                  ...(account?.userLevelName ? { plan: account.userLevelName } : {}),
                }
              : {}),
          };
          // Persist refreshed tokens and account metadata together in one write;
          // client.auth.set replaces the record without merging.
          await saveKimiAccountAuth(runtime, {
            ...currentAuth,
            ...(needsAccountSave && account?.userId ? { accountId: account.userId } : {}),
            ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
          }).catch(() => {});
        }
        return usage;
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(
        provider: { models?: Record<string, KimiProviderModel> } = {},
        { auth, signal }: { auth?: MagpieAuthRecord; signal?: AbortSignal } = {},
      ): Promise<Record<string, KimiProviderModel>> {
        const fallback =
          provider.models ??
          staticProviderModels(config, resolveKimiDefaultRegion(config, env), env);
        if (!auth) return fallback;

        const region = resolveKimiAccountRegion(auth, config, env);
        const baseUrl = resolveKimiNativeBaseUrl(config.protocol, region, env);
        const npm = getKimiSdkPackage(config.protocol);
        const token = auth.type === "api" ? auth.key : auth.access;
        if (typeof token !== "string" || !token) {
          throw toSignInExpiredError(
            new Error("Kimi Code account has no credential; sign in again."),
          );
        }

        let currentAuth = auth;
        let refreshedTokens = false;
        let refreshError: unknown;
        const discovered = await discoverKimiModelMetadata(token, {
          region,
          protocol: config.protocol,
          baseUrl,
          env,
          signal,
          headers: getKimiNativeHeaders(config, env),
          refresh: async () => {
            try {
              const refreshed = await refreshKimiAccountTokens(runtime, currentAuth, {
                signal,
                persist: false,
                discoverModels: false,
              });
              if (refreshed) {
                currentAuth = withRefreshedTokens(currentAuth, refreshed, region);
                refreshedTokens = true;
              }
              return refreshed?.access ?? null;
            } catch (error) {
              refreshError = error;
              throw error;
            }
          },
        });
        if (refreshError) throw refreshError;

        const previousExtras: KimiOAuthExtras = getKimiAuthExtras(currentAuth);
        const hasDiscovered = Object.keys(discovered).length > 0;
        const extras = hasDiscovered ? discovered : previousExtras;
        const extrasChanged =
          hasDiscovered && JSON.stringify(discovered) !== JSON.stringify(previousExtras);
        if (refreshedTokens || extrasChanged) {
          // Persist refreshed tokens and catalog extras together in one write so
          // saving extras never overwrites fresh tokens with the stale snapshot.
          await saveKimiAccountAuth(runtime, {
            ...currentAuth,
            ...(extrasChanged ? { extras: discovered } : {}),
          });
        }

        const models = buildKimiProviderModels(extras, {
          config: config.model,
          protocol: config.protocol,
          region,
          baseUrl,
          npm,
        });
        if (!hasDiscovered) {
          const marked = models as Record<string, unknown> & Record<symbol, unknown>;
          marked[Symbol.for("magpie.fellBack")] = true;
          marked[Symbol.for("magpie.fellBackWhy")] =
            "Kimi model discovery returned no catalog; showing cached or static models.";
        }
        return models;
      },
    },

    async "chat.headers"(
      chatInput: { model?: { providerID?: string }; sessionID?: string },
      output: { headers: Record<string, string | undefined> },
    ): Promise<void> {
      if (chatInput?.model?.providerID !== PROVIDER_ID) return;
      if (typeof chatInput.sessionID === "string" && chatInput.sessionID) {
        output.headers[KIMI_SESSION_HEADER] = chatInput.sessionID;
      }
    },
  };
};

export const _internal = {
  createKimiLoader,
  extractKimiRequestContext,
  getKimiNativeHeaders,
  loadKimiNativeConfig,
  parseRegionChoice,
  refreshKimiAccountTokens,
  resolveKimiAccountRegion,
  resolveKimiNativeBaseUrl,
  toConfigProviderModels,
  toOAuthSuccess,
};
