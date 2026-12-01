import type {
  AgentOutputCommitPort,
  GraphManagedGitPort,
  GraphOperatorActivationContext,
} from "@pico/core/agent-output-contracts";
import type { AgentGraphProfileSnapshot } from "@pico/core/agent-graph-contracts";
import type { ConfiguredSubagentCatalogPort } from "@pico/core/subagent-capabilities";
import { GraphManagedGitTool } from "@pico/runtime";
import { createAgentOutputTool } from "@pico/runtime/agent-output-tool";
import { createAgentSwarmStatusTool } from "@pico/runtime/agent-swarm-status-tool";
import { PlanCoordinator } from "@pico/runtime/plan-coordinator";
import { PlanConflictError } from "@pico/core";
import {
  AGENT_GRAPH_SUPERVISOR_TOOL_NAMES,
  AGENT_SWARM_SUPERVISOR_TOOL_NAMES,
} from "@pico/core/agent-graph-tool-names";

import {
  createAgentGraphSupervisorTools,
  type AgentGraphRootToolContext,
  type AgentGraphSupervisorToolPort,
} from "./agent-graph-tools.js";
import type { Session } from "@pico/pico-host/session";
import type { ToolExecutionContext } from "./tool-registry-contract.js";
import type { ToolRegistry } from "@pico/pico-host/tool-registry";

export type AgentGraphBinding =
  | {
      readonly kind: "root";
      readonly graph?: { readonly graphId: string; readonly epoch: number };
      readonly getRootContext: () => AgentGraphRootToolContext | undefined;
      readonly toolPort: AgentGraphSupervisorToolPort;
    }
  | {
      readonly kind: "operator";
      readonly getActivationContext: () => GraphOperatorActivationContext | undefined;
      readonly outputPort: AgentOutputCommitPort;
      readonly managedGit?: GraphManagedGitPort;
      readonly profileSnapshot: AgentGraphProfileSnapshot;
      readonly executionPermissionMode: "ask" | "full-access";
    };

export interface AgentGraphToolRegistrationInput {
  readonly registry: ToolRegistry;
  readonly agentGraph: AgentGraphBinding | undefined;
  readonly backgroundPolicy: boolean;
  readonly orchestrationMode: () => "default" | "graph" | "swarm";
  readonly collaborationMode: () => "agent" | "plan" | "research";
  readonly mainProcessSandboxBypass: boolean;
  readonly configuredSubagentCatalog?: ConfiguredSubagentCatalogPort;
  readonly baselineToolNames: string[];
}

/**
 * GOV-26 phase 1：Graph 执行边界适配。
 *
 * Graph supervisor/operator tools and their durable-plan attachment stay behind
 * this port; AgentRuntime only decides when the Graph binding is present.
 */
export function registerAgentGraphTools(input: AgentGraphToolRegistrationInput): boolean {
  const binding = input.agentGraph;
  const graphManagedGitAvailable =
    binding?.kind === "operator" &&
    binding.managedGit !== undefined &&
    input.collaborationMode() === "agent" &&
    input.mainProcessSandboxBypass;
  if (binding?.kind === "root") {
    if (input.backgroundPolicy || input.orchestrationMode() === "default") {
      throw new Error("Graph root tools require a foreground Graph Mode Runtime");
    }
    for (const tool of createAgentGraphSupervisorTools({
      getRootContext: binding.getRootContext,
      port: binding.toolPort,
      swarm: input.orchestrationMode() === "swarm",
      ...(input.configuredSubagentCatalog
        ? { configuredSubagents: { catalog: input.configuredSubagentCatalog } }
        : {}),
    })) {
      input.registry.register(tool);
    }
    if (input.orchestrationMode() === "swarm") {
      const readSwarmStatus = binding.toolPort.readSwarmStatus;
      if (!readSwarmStatus) throw new Error("Swarm status application is unavailable");
      input.registry.register(
        createAgentSwarmStatusTool({
          getRootContext: binding.getRootContext,
          port: { readSwarmStatus: (value) => readSwarmStatus.call(binding.toolPort, value) },
        }),
      );
    }
    input.baselineToolNames.push(
      ...(input.orchestrationMode() === "swarm"
        ? AGENT_SWARM_SUPERVISOR_TOOL_NAMES
        : AGENT_GRAPH_SUPERVISOR_TOOL_NAMES),
    );
  } else if (binding?.kind === "operator") {
    input.registry.register(
      createAgentOutputTool<ToolExecutionContext>({
        getActivationContext: binding.getActivationContext,
        port: binding.outputPort,
      }),
    );
    input.baselineToolNames.push("agent_output");
    if (graphManagedGitAvailable) {
      input.registry.register(new GraphManagedGitTool(binding.managedGit!));
      input.baselineToolNames.push("graph_git");
    }
  }
  return graphManagedGitAvailable;
}

/** Reattach an approved durable plan execution already bound to this Graph epoch. */
export async function attachGraphBoundPlanExecution(input: {
  readonly session: Session;
  readonly graph: { readonly graphId: string; readonly epoch: number };
}): Promise<{ readonly coordinator: PlanCoordinator; readonly planId: string } | undefined> {
  if (!input.session.runtimeEventStore) return undefined;
  const coordinator = new PlanCoordinator(input.session.runtimeEventStore, {
    sessionId: input.session.id,
    invocationId: "plan-control:graph-attach",
    runId: "plan-control:graph-attach",
    turnId: "turn:plan-control:graph-attach",
    writeGuard: input.session,
  });
  const projection = await coordinator.project();
  const execution = projection.execution;
  if (
    execution?.graph?.graphId !== input.graph.graphId ||
    execution.graph.epoch !== input.graph.epoch
  )
    return undefined;
  if (execution.status !== "active")
    throw new PlanConflictError(`Bound plan execution is ${execution.status}`);
  return { coordinator, planId: execution.planId };
}
