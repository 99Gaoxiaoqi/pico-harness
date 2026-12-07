import type {
  MemoryAutoRecallScope,
  MemoryRecallMode,
  MemoryRecallTriggerPolicy,
} from "@pico/core/atomic-memory-runtime-contracts";
import {
  DEFAULT_WEB_SEARCH_SETTINGS,
  type RuntimeWebSearchSettings,
} from "@pico/runtime/web-search";
import { UserConfigStore } from "./config/user-config-store.js";
import { resolveMemoryRecallMode } from "./memory-recall-query.js";

/**
 * Trusted host memory recall inputs. Every field is optional so a provider-less
 * caller still falls back to user config, then to the conservative defaults.
 */
export interface AgentRuntimeMemoryDependencyConfig {
  /** Trusted parent Run snapshot; children cannot widen its configured search source. */
  readonly webSearchSettings?: RuntimeWebSearchSettings;
  /** Host-resolved memory recall mode; omitted callers read user config. */
  readonly memoryRecallMode?: MemoryRecallMode;
  /** "user_turn" (default) recalls once per user event; "model_turn" is the legacy path. */
  readonly memoryAutoRecallScope?: MemoryAutoRecallScope;
  /** Automatic recall budget; preview and search budgets are independent. */
  readonly memoryAutoMaxItems?: number;
  readonly memoryAutoMaxTokens?: number;
  /** Shadow selector observation; never changes the injected lexical block. */
  readonly memoryRecallShadow?: boolean;
  /** Adaptive trigger gate; "always" keeps the existing behavior. */
  readonly memoryRecallTriggerPolicy?: MemoryRecallTriggerPolicy;
  readonly memoryRecallTriggerNoHits?: number;
  readonly memoryRecallTriggerMaxSkips?: number;
  /** Lexical recency multiplier for Items older than 90 days. */
  readonly memoryRecallDecayFactor?: number;
}

export interface AgentRuntimeMemoryConfig {
  readonly webSearchSettings: RuntimeWebSearchSettings;
  /** Fields passed verbatim to AgentMemoryWiringHost. */
  readonly wiring: {
    readonly memoryRecallMode: MemoryRecallMode;
    readonly memoryAutoRecallScope: MemoryAutoRecallScope;
    readonly memoryAutoMaxItems: number;
    readonly memoryAutoMaxTokens: number;
    readonly memoryRecallShadow: boolean;
    readonly memoryRecallTriggerPolicy: MemoryRecallTriggerPolicy;
    readonly memoryRecallTriggerNoHits: number;
    readonly memoryRecallTriggerMaxSkips: number;
    readonly memoryRecallDecayFactor: number;
  };
}

/** One user-config read resolves search plus every memory recall switch. */
export async function resolveAgentRuntimeMemoryConfig(
  dependencies: AgentRuntimeMemoryDependencyConfig & { readonly isolatedHeadless?: boolean },
  picoHome: string,
): Promise<AgentRuntimeMemoryConfig> {
  const needsUserDefaults =
    !dependencies.isolatedHeadless &&
    (dependencies.webSearchSettings === undefined ||
      dependencies.memoryRecallMode === undefined ||
      dependencies.memoryAutoRecallScope === undefined ||
      dependencies.memoryAutoMaxItems === undefined ||
      dependencies.memoryAutoMaxTokens === undefined ||
      dependencies.memoryRecallShadow === undefined ||
      dependencies.memoryRecallTriggerPolicy === undefined ||
      dependencies.memoryRecallTriggerNoHits === undefined ||
      dependencies.memoryRecallTriggerMaxSkips === undefined ||
      dependencies.memoryRecallDecayFactor === undefined);
  const defaults = needsUserDefaults
    ? (await new UserConfigStore({ picoHome }).read()).config.defaults
    : undefined;
  return {
    webSearchSettings: Object.freeze({
      ...(dependencies.webSearchSettings ??
        (dependencies.isolatedHeadless
          ? DEFAULT_WEB_SEARCH_SETTINGS
          : (defaults?.webSearch ?? DEFAULT_WEB_SEARCH_SETTINGS))),
    }),
    wiring: {
      memoryRecallMode: resolveMemoryRecallMode(
        dependencies.memoryRecallMode ?? defaults?.memory?.recallMode,
      ),
      memoryAutoRecallScope:
        dependencies.memoryAutoRecallScope ?? defaults?.memory?.autoRecallScope ?? "user_turn",
      memoryAutoMaxItems: dependencies.memoryAutoMaxItems ?? defaults?.memory?.autoMaxItems ?? 4,
      memoryAutoMaxTokens:
        dependencies.memoryAutoMaxTokens ?? defaults?.memory?.autoMaxTokens ?? 480,
      memoryRecallShadow:
        dependencies.memoryRecallShadow ?? defaults?.memory?.recallShadow ?? false,
      memoryRecallTriggerPolicy:
        dependencies.memoryRecallTriggerPolicy ?? defaults?.memory?.recallTriggerPolicy ?? "always",
      memoryRecallTriggerNoHits:
        dependencies.memoryRecallTriggerNoHits ?? defaults?.memory?.recallTriggerNoHits ?? 5,
      memoryRecallTriggerMaxSkips:
        dependencies.memoryRecallTriggerMaxSkips ?? defaults?.memory?.recallTriggerMaxSkips ?? 3,
      memoryRecallDecayFactor:
        dependencies.memoryRecallDecayFactor ?? defaults?.memory?.recallDecayFactor ?? 0.5,
    },
  };
}
