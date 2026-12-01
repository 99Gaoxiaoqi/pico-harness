import { useMemo } from "react";
import { previewData } from "./fixture.js";
import type { UsageView } from "./model.js";
import type { RuntimePerform, RuntimePorts } from "./runtime-ports.js";
import { invoke } from "./runtime-request.js";
import { parseUsage } from "./usage/runtime-projection.js";

export interface UsageActions {
  queryUsage(input?: {
    readonly workspacePath?: string;
    readonly from?: number;
    readonly to?: number;
  }): Promise<UsageView | undefined>;
}

export interface UsageDomainPorts extends RuntimePorts {
  readonly perform: RuntimePerform;
}

/** Usage reads stay on demand; panels own their own query cadence. */
export function useUsageActions(ports: UsageDomainPorts): UsageActions {
  const { preview, perform } = ports;
  return useMemo<UsageActions>(
    () => ({
      async queryUsage(input = {}) {
        let usage: UsageView | undefined;
        await perform("usage-query", async (bridge) => {
          if (preview) {
            usage = { ...previewData.usage, refreshedAt: Date.now() };
            return;
          }
          const params = {
            ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
            ...(input.from !== undefined ? { from: input.from } : {}),
            ...(input.to !== undefined ? { to: input.to } : {}),
          };
          usage = {
            ...parseUsage(await invoke(bridge, "usage.get", params)),
            refreshedAt: Date.now(),
          };
        });
        return usage;
      },
    }),
    [perform, preview],
  );
}
