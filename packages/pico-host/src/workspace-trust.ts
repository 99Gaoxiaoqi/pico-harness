import {
  ensureWorkspaceTrusted as ensureStoredWorkspaceTrust,
  WorkspaceTrustStore as StorageWorkspaceTrustStore,
  type WorkspaceTrustResult,
} from "@pico/storage/workspace-trust-store";
import {
  WORKSPACE_TRUST_RISKS,
  type WorkspaceTrustPrompt,
} from "@pico/core/workspace-trust-contract";
import { resolvePicoHome } from "@pico/storage/pico-paths";

export type {
  WorkspaceTrustDecision,
  WorkspaceTrustPrompt,
  WorkspaceTrustPromptRequest,
} from "@pico/core/workspace-trust-contract";
export type { WorkspaceTrustResult } from "@pico/storage/workspace-trust-store";

export interface WorkspaceTrustStoreOptions {
  /** Omitted in production to use the Host-controlled PICO_HOME. */
  readonly userStateDirectory?: string;
  readonly now?: () => Date;
}

/** Host adapter that supplies the product-owned default user state directory. */
export class WorkspaceTrustStore extends StorageWorkspaceTrustStore {
  constructor(options: WorkspaceTrustStoreOptions = {}) {
    super({
      userStateDirectory: options.userStateDirectory ?? resolvePicoHome(),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  }
}

export interface EnsureWorkspaceTrustedOptions {
  readonly store?: WorkspaceTrustStore;
  /** Missing interactive UI must fail closed rather than auto-trust a project. */
  readonly prompt?: WorkspaceTrustPrompt;
}

/** Run before any project-level configuration, instructions, or executable hooks are read. */
export async function ensureWorkspaceTrusted(
  workspacePath: string,
  options: EnsureWorkspaceTrustedOptions = {},
): Promise<WorkspaceTrustResult> {
  return await ensureStoredWorkspaceTrust(
    options.store ?? new WorkspaceTrustStore(),
    workspacePath,
    {
      risks: WORKSPACE_TRUST_RISKS,
      ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
    },
  );
}
