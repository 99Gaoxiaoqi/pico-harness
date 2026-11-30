import { parseKeybindingMap, type KeybindingMap } from "@pico/core/keybindings-schema";
import type { RuntimeMethod, RuntimeParams, RuntimeResult } from "@pico/protocol";

/** Minimal RPC port: the daemon owns project-config reads; the client only consumes them. */
export interface ProjectConfigReader {
  request<Method extends RuntimeMethod>(
    method: Method,
    params: RuntimeParams<Method>,
  ): Promise<RuntimeResult<Method>>;
}

/**
 * Load keybinding overrides through `config.get` instead of reading
 * `.pico/config.json` in-process. Parse/validation stays shared with the host
 * via the pure Core schema; malformed values fall back to defaults at the
 * caller's catch site.
 */
export async function loadKeybindingOverrides(
  client: ProjectConfigReader,
  workspacePath: string,
): Promise<KeybindingMap> {
  const { config } = await client.request("config.get", { workspacePath });
  return parseKeybindingMap((config as Record<string, unknown>)["keybindings"]);
}
