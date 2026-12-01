import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { DesktopRuntimeMethod, RuntimeParams, RuntimeResult } from "@pico/protocol";
import type { DesktopBridge } from "../preload/contract.js";
import type { AppData } from "./model.js";

/** Stable transport entry shared by runtime domain hooks; never closes over store state. */
export type RuntimeRequest = <Method extends DesktopRuntimeMethod>(
  bridge: DesktopBridge,
  method: Method,
  params: RuntimeParams<Method>,
) => Promise<RuntimeResult<Method>>;

export type RuntimeNotify = (text: string | undefined, kind?: "notice" | "error") => void;

/** Runs one user action with busy/error handling. */
export type RuntimePerform = (
  label: string,
  operation: (bridge: DesktopBridge) => Promise<void>,
) => Promise<boolean>;

/**
 * Ports every runtime domain hook receives. `dataRef` is the store's live
 * snapshot; `request` and `notify` are the only transport/feedback surfaces a
 * domain may use, so domains stay free of React state ownership.
 */
export interface RuntimePorts {
  readonly preview: boolean;
  readonly dataRef: MutableRefObject<AppData>;
  readonly setData: Dispatch<SetStateAction<AppData>>;
  readonly request: RuntimeRequest;
  readonly notify: RuntimeNotify;
}
