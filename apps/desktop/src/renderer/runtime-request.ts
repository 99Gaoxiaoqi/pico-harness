import type { DesktopRuntimeMethod, RuntimeParams, RuntimeResult } from "@pico/protocol";
import type { DesktopBridge } from "../preload/contract.js";
import { friendlyErrorMessage } from "./runtime-errors.js";

export class RuntimeInvocationError extends Error {
  readonly retryable: boolean;
  constructor(
    readonly code: string,
    message: string,
    retryable: boolean,
    readonly outcome: "not_executed" | "unknown" = "unknown",
  ) {
    super(`${code}: ${message}`);
    this.name = "RuntimeInvocationError";
    this.retryable = code === "RUNTIME_REQUEST_TIMEOUT" ? false : retryable;
  }
}

export function isMemoryConflict(error: unknown): boolean {
  return error instanceof RuntimeInvocationError && error.code === "CONFLICT";
}

export async function invoke<Method extends DesktopRuntimeMethod>(
  bridge: DesktopBridge,
  method: Method,
  params: RuntimeParams<Method>,
): Promise<RuntimeResult<Method>> {
  const call = bridge.runtime[method];
  const result = await call(params);
  if (!result.ok) {
    throw new RuntimeInvocationError(
      result.error.code,
      result.error.message,
      result.error.retryable,
      result.error.outcome ?? "unknown",
    );
  }
  return result.value;
}

export async function optionalInvoke<Method extends DesktopRuntimeMethod>(
  bridge: DesktopBridge,
  method: Method,
  params: RuntimeParams<Method>,
): Promise<
  | { readonly value: RuntimeResult<Method>; readonly error?: never }
  | { readonly value?: never; readonly error: string }
> {
  try {
    return { value: await invoke(bridge, method, params) };
  } catch (error) {
    return { error: friendlyErrorMessage(error) };
  }
}

export async function optionalEntry<Key extends string, Method extends DesktopRuntimeMethod>(
  key: Key,
  bridge: DesktopBridge,
  method: Method,
  params: RuntimeParams<Method>,
) {
  return [key, await optionalInvoke(bridge, method, params)] as const;
}
