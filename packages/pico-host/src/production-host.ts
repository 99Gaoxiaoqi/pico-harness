import { subagentThinkingLevel } from "./configured-subagent-executor.js";
import { AtomicMemoryLifecycle } from "@pico/runtime";
import { recoverRegisteredAtomicMemory } from "./atomic-memory-recovery-host.js";
import type { Session } from "./session.js";
import { createConfiguredSubagentCatalog } from "./configured-subagent-catalog.js";
import { listSubagentConnections } from "./subagent-connections.js";
import { loadAgentCatalog } from "./agent-catalog.js";
import {
  createCatalogAgentGraphOperatorProfileCatalog,
  createConfiguredAgentGraphOperatorProfileCatalog,
  type MutableAgentGraphOperatorProfileCatalog,
} from "@pico/runtime";
import { bindAgentGraphOperatorExecutionBoundary } from "./product-agent-graph-execution-boundary.js";
import type { AgentSwarmAuthorizationSource } from "@pico/core";
import { SqliteAgentGraphControlStoreAdapter } from "@pico/runtime";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  ApprovalNotice as HostApprovalNotice,
  ApprovalNotifier as HostApprovalNotifier,
} from "./approval-manager.js";
import type { PermissionSessionScope } from "@pico/runtime/session-permission-policy";
import type { HookTrustAuthority } from "./hooks/trust/store.js";
type ApprovalNotice = HostApprovalNotice<PermissionSessionScope>;
type ApprovalNotifier = HostApprovalNotifier<PermissionSessionScope>;
import { bashCommandFromArgs } from "@pico/runtime/bash-paths";
import { assertValidAgentGraphOperatorProfileSnapshot } from "@pico/runtime";
import { createCliSessionId, listCliSessionCatalogEntries } from "@pico/storage/session-resolver";
import { globalSessionManager } from "./session.js";
import type { SessionManagerLease } from "./session-manager.js";
import {
  AgentRuntime,
  type RunAgentCliResult,
  type RuntimeSessionResourceChangedNotice,
} from "./agent-runtime.js";
import { currentRuntimeRun, RuntimeRun } from "./product-runtime-run.js";
import type { AgentGraphRunLaunchState } from "@pico/runtime";
import { inspectAgentGraphExactRun } from "@pico/runtime/agent-graph";
import type { PlanHandoff } from "@pico/runtime/plan-handoff";
import { PlanCoordinator } from "@pico/runtime/plan-coordinator";
import type { PlanProjection } from "@pico/core";
import {
  planReviewOperationId,
  planReviewRunId,
  planReviewTransitionOperationId,
} from "@pico/core/plan-review-identity";
import { createEngineRuntimePort } from "./engine-runtime-port-adapter.js";
import {
  createAgentGraphWorkspaceHost,
  type AgentGraphRunToolBinding,
  type AgentGraphWorkspaceHost,
  type CreateAgentGraphWorkspaceHostOptions,
  type ExecuteHostedAgentGraphRunInput,
} from "./product-agent-graph-host.js";
import { assertAgentGraphRootRunSettled } from "@pico/runtime/agent-graph";
import { createSessionRuntime } from "./session-runtime.js";
import type {
  WorkspaceRunContext,
  WorkspaceRunStatus,
  WorkspaceTaskRuntime,
} from "./workspace-task-runtime.js";
import { SilentReporter } from "@pico/runtime";
import { loadPicoProjectConfig } from "./config/pico-config.js";
import { EffectiveConfigResolver } from "./config/effective-config.js";
import { UserConfigStore } from "./config/user-config-store.js";
import { resolveTrustedEffectiveMcpSources } from "./effective-mcp-config.js";
import { redactSensitiveText } from "@pico/runtime/sensitive-data-redaction";
import { UserMcpConfigStore } from "./user-mcp-config-store.js";
import {
  createPlatformCredentialVault,
  type CredentialVault,
} from "./provider/credential-vault.js";
import {
  assertCredentialRefMatchesProvider,
  credentialRefForProvider,
  normalizeProviderEndpoint,
  parseProviderCredentialRef,
} from "@pico/core/provider-identity";
import { resolveModelRouteCapabilities } from "@pico/runtime";
import { loadEffectiveModelRuntime } from "./provider/effective-model-runtime.js";
import { logger } from "./logger.js";
import { resolvePicoHome, resolvePicoPaths } from "@pico/storage/pico-paths";
import { coordinateReasoningLevel } from "@pico/runtime";
import {
  BACKGROUND_HARDLINE_VERSION,
  BACKGROUND_HOOK_VERSION,
  prepareBackgroundAutonomousPolicy,
} from "./background-autonomous-policy.js";
import { automationDeniedTools } from "@pico/runtime/automation-tool-policy";
import {
  assessSandboxBoundaryExpansion,
  type ExecutionBoundary,
  type SandboxBoundaryExpansion,
} from "@pico/core/permission-profile";
import { hasExplicitNetworkIntent } from "./workspace-sandbox.js";
import { canonicalizeSandboxBoundaryExpansion } from "@pico/runtime/sandbox-boundary-path";
import { workspaceAccessesFromCall } from "./workspace-roots.js";
import { WorkspaceTrustStore } from "./workspace-trust.js";
import type { CronJobRecord, CronRunRecord } from "@pico/storage/runtime-control-types";
import { createCronWorkspaceRuntimeFactory } from "./cron-workspace-runtime.js";
import {
  DesktopInteractionBroker,
  DesktopInteractionVersionConflictError,
  type DesktopInteractionEvent,
} from "./desktop-interaction-broker.js";
import { FileDesktopInteractionStore } from "./desktop-interaction-store.js";
import { DesktopReporter, type DesktopReporterEvent } from "./index.js";
import type { SessionSubscriptionRegistry } from "./session-subscription-owner.js";
import { PersistentActiveOverlay } from "./session-active-overlay.js";
import { DesktopRuntimeService } from "./desktop-runtime-service.js";
import type { PlanControlResponse } from "./plan-control-port.js";
import { DesktopAutomationService } from "./desktop-automation-service.js";
import { buildApprovalRequestedPayload } from "./index.js";
import {
  createRuntimeNotification,
  isJsonObject,
  isJsonValue,
  RUNTIME_ERROR_CODES,
  RuntimeProtocolError,
  type JsonObject,
} from "@pico/protocol";
import { LocalDaemonHost } from "./local-daemon-host.js";
import { resolveWorkspaceTopLevel } from "./workspace-registry.js";
import { WorkspaceRegistrationStore } from "./workspace-registration.js";
import { WorkspaceRuntimeService } from "./workspace-runtime-service.js";
import { INTERRUPTED_DAEMON_RUN_ERROR } from "./workspace-run-lifecycle.js";
import { agentGraphLaunchStateFromWorkspaceRun } from "./agent-graph-launch-state.js";
import { BrowserAgentCommandBroker } from "./browser-agent-command-broker.js";
import { ClientCapabilityCommandBroker } from "./client-capability-command-broker.js";
import { loadDesktopClientToken } from "./desktop-client-token.js";
import { SqliteRuntimeEventStore } from "@pico/storage/sqlite/sqlite-runtime-event-store";
import type { AgentGraphApplicationService } from "@pico/runtime/agent-graph";
import type { AgentGraph } from "@pico/core/agent-graph-contracts";
import { AGENT_GRAPH_SUPERVISOR_TOOL_NAMES } from "./agent-graph-tools.js";
import { PluginRuntimeSnapshotRegistry } from "./plugins/plugin-runtime-snapshot-registry.js";
import {
  createBuiltinPluginCapabilityRegistry,
  type PluginCapabilityRegistry,
} from "./plugins/plugin-capability.js";
import {
  configureExecutionLearningHost,
  executionLearningHost,
} from "./execution-learning-host.js";
import { ProviderAtomicMemoryModel } from "./atomic-memory-runtime.js";
import { createProvider } from "./provider/factory.js";
import { CostTracker } from "./cost-tracker.js";
import { billingRouteForProvider } from "@pico/runtime/provider-billing-route";
import { requestContextForProvider } from "./runtime-assembly.js";
import { SqliteRuntimeControlStore } from "@pico/storage/sqlite/sqlite-runtime-control-store";

export interface ProductionLocalDaemonHostOptions {
  acquireMemoryResidency?: () => { release(): void };
  registrationStore?: WorkspaceRegistrationStore;
  trustStore?: WorkspaceTrustStore;
  agentRuntime?: AgentRuntime;
  credentialVault?: CredentialVault;
  userConfigStore?: UserConfigStore;
  userMcpConfigStore?: UserMcpConfigStore;
  effectiveConfigResolver?: EffectiveConfigResolver;
  /** Host-owned registry shared by Desktop catalog and AgentRuntime activation. */
  pluginRuntimeSnapshotRegistry?: PluginRuntimeSnapshotRegistry;
  /** Optional host-owned, restricted Provider/Tool capability factories. */
  pluginCapabilityRegistry?: PluginCapabilityRegistry;
  /** Whether the production host releases an injected plugin registry on close. */
  ownsPluginRuntimeSnapshotRegistry?: boolean;
  /** Test/embedding seam; production uses the canonical workspace Graph host factory. */
  agentGraphWorkspaceHostFactory?: (
    options: CreateAgentGraphWorkspaceHostOptions,
  ) => AgentGraphWorkspaceHost;
  /** Test/embedding observer for exact Plan review admission singleflight. */
  planReviewAdmissionObserver?: (event: {
    readonly operationId: string;
    readonly phase: "started" | "joined";
  }) => void;
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Production-safe assembly. Cron remains the only autonomous source. Authenticated
 * run.start is foreground-only: it requires a trusted workspace and retains approval/
 * AskUser boundaries owned by this daemon.
 */

/**
 * Host lifecycle surface the assembled automations service needs. Bound late by
 * createProductionLocalDaemonHost because the LocalDaemonHost instance is created
 * after the services (the old single-function scope closed over it implicitly).
 */
export interface ProductionHostControl {
  readonly status: "stopped" | "starting" | "running" | "stopping";
  refreshRegisteredWorkspaces(): Promise<void>;
  readonly registeredWorkspaces: readonly string[];
  runCronJobNow(workspacePath: string, cronJobId: string): Promise<CronRunRecord>;
}

/** The assembled control-plane services + the closures the host lifecycle needs. */
export interface ProductionRuntimeServices {
  readonly service: WorkspaceRuntimeService;
  readonly desktopService: DesktopRuntimeService;
  readonly registrationStore: WorkspaceRegistrationStore;
  readonly validateAutomation: (
    job: CronJobRecord,
  ) => Promise<{ allowed: boolean; reason?: string }>;
  readonly picoHome: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly agentRuntime: AgentRuntime;
  readonly effectiveConfigResolver: EffectiveConfigResolver;
  readonly credentialVault: CredentialVault;
  readonly trustStore: WorkspaceTrustStore;
  /** Binds the host lifecycle once the LocalDaemonHost exists. */
  attachHost(control: ProductionHostControl): void;
  /** Binds the Runtime Host-owned Session live channel after Host Epoch exists. */
  attachSessionSubscriptions(registry: SessionSubscriptionRegistry): void;
  /** Flushes the in-memory Active Overlay before a subscription captures its bootstrap. */
  flushSessionOverlay(workspacePath: string, sessionId: string): Promise<void>;
}

/**
 * Assembles the production DesktopRuntimeService (and its WorkspaceRuntimeService
 * substrate). Shared by createProductionLocalDaemonHost and, from 3-B-3, the
 * runtime-host bridge composition factory so both transports serve the same services.
 */
export function createProductionRuntimeServices(
  options: ProductionLocalDaemonHostOptions = {},
): ProductionRuntimeServices {
  const suppliedEnv = options.env ?? process.env;
  // `options.env` is an overlay/test seam and may intentionally contain only model
  // credentials. Freeze one state root up front, then give every assembled service the
  // same explicit PICO_HOME so no child falls back to a different process/default root.
  const picoHome = resolvePicoHome(
    suppliedEnv["PICO_HOME"] === undefined ? {} : { picoHome: suppliedEnv["PICO_HOME"] },
  );
  const env: Readonly<Record<string, string | undefined>> = {
    ...suppliedEnv,
    PICO_HOME: picoHome,
  };
  const trustStore =
    options.trustStore ?? new WorkspaceTrustStore({ userStateDirectory: picoHome });
  const agentRuntime = options.agentRuntime ?? new AgentRuntime();
  const atomicMemoryLifecycle = new AtomicMemoryLifecycle(options.acquireMemoryResidency);
  const browserAgentBroker = new BrowserAgentCommandBroker();
  const clientCapabilityBroker = new ClientCapabilityCommandBroker({
    loadClientToken: () => loadDesktopClientToken(picoHome),
  });
  if (
    options.pluginRuntimeSnapshotRegistry &&
    options.pluginCapabilityRegistry &&
    options.pluginRuntimeSnapshotRegistry.capabilityRegistry !== options.pluginCapabilityRegistry
  ) {
    throw new Error(
      "Production Plugin snapshot and activation must share the exact capability registry",
    );
  }
  const pluginCapabilityRegistry =
    options.pluginRuntimeSnapshotRegistry?.capabilityRegistry ??
    options.pluginCapabilityRegistry ??
    createBuiltinPluginCapabilityRegistry();
  const pluginRuntimeSnapshotRegistry =
    options.pluginRuntimeSnapshotRegistry ??
    new PluginRuntimeSnapshotRegistry({
      env,
      picoHome,
      capabilityRegistry: pluginCapabilityRegistry,
    });
  const ownsPluginRuntimeSnapshotRegistry =
    options.ownsPluginRuntimeSnapshotRegistry ??
    options.pluginRuntimeSnapshotRegistry === undefined;
  const credentialVault =
    options.credentialVault ?? createPlatformCredentialVault(process.platform, env);
  const userConfigStore = options.userConfigStore ?? new UserConfigStore({ picoHome });
  const configuredSubagentCatalog = createConfiguredSubagentCatalog({
    getPresets: async () => (await userConfigStore.read()).config.subagents?.presets ?? [],
    getConnections: () => listSubagentConnections(userConfigStore),
  });
  const userMcpConfigStore = options.userMcpConfigStore ?? new UserMcpConfigStore({ picoHome });
  const effectiveConfigResolver =
    options.effectiveConfigResolver ?? new EffectiveConfigResolver({ userConfigStore });
  const sharedMemoryModelFactory: Parameters<
    typeof configureExecutionLearningHost
  >[1]["modelFactory"] = async (workDir, identity, sessionId) => {
    const canonical = await trustStore.canonicalize(workDir);
    if (!(await trustStore.isTrusted(canonical)))
      throw new Error("Learning workspace trust revoked");
    const routeId = `${identity.providerId}/${identity.modelId}`;
    const runtime = await loadEffectiveModelRuntime({
      workDir,
      projectTrusted: true,
      env,
      userConfigStore,
      configResolver: effectiveConfigResolver,
      credentialVault,
      preferredModelRouteId: routeId,
    });
    const route = runtime.router.routes.find(
      (route) => route.providerId === identity.providerId && route.model === identity.modelId,
    );
    if (
      !route ||
      route.id !== routeId ||
      ["missing", "unsupported"].includes(
        runtime.credentials[identity.providerId]?.state ?? "missing",
      )
    )
      throw new Error("Current learning model route unavailable");
    const selected = runtime.router.providerConfig(route.id);
    const configRevision = createHash("sha256")
      .update(
        JSON.stringify([
          selected.provider,
          selected.config.baseURL,
          selected.route.id,
          selected.config.model,
        ]),
      )
      .digest("hex");
    if (identity.configRevision && identity.configRevision !== configRevision)
      throw new Error("Learning model authority changed");
    const ledger = new SqliteRuntimeControlStore({
      storageRoot: resolvePicoPaths(workDir, { picoHome }).workspace.root,
    });
    try {
      const provider = new CostTracker(
        createProvider(selected.provider, selected.config),
        billingRouteForProvider(selected.provider, selected.config),
        undefined,
        {
          ledger,
          recordRuntimeEvents: false,
          contextFacts: requestContextForProvider(selected.provider, selected.config),
          context: { purpose: "memory_review", sessionId },
        },
      );
      return { model: new ProviderAtomicMemoryModel(provider), dispose: () => ledger.close() };
    } catch (error) {
      ledger.close();
      throw error;
    }
  };
  configureExecutionLearningHost(picoHome, { modelFactory: sharedMemoryModelFactory });
  const registrationStore =
    options.registrationStore ??
    new WorkspaceRegistrationStore(join(picoHome, "daemon-workspaces.json"));
  const validateAutomation = async (
    job: CronJobRecord,
  ): Promise<{ allowed: boolean; reason?: string }> => {
    try {
      await prepareBackgroundAutonomousPolicy({
        diagnostics: logger,
        workDir: job.workspacePath,
        policy: job.policySnapshot,
        trustStore,
      });
      const deniedTools = automationDeniedTools(job.policySnapshot.allowedTools);
      if (deniedTools.length > 0) {
        throw new Error(`Cron Job 包含未显式授权的工具: ${deniedTools.join(", ")}`);
      }
      const route = await resolveCronModelRoute(job, effectiveConfigResolver);
      if (route.auth !== "none" && !(await credentialVault.has(job.credentialRef))) {
        throw new Error(`系统凭证库中不存在 ${job.credentialRef}`);
      }
      return { allowed: true };
    } catch (error) {
      return { allowed: false, reason: error instanceof Error ? error.message : String(error) };
    }
  };
  const pendingApprovals = new Map<string, PendingInteraction>();
  const pendingPrompts = new Map<string, PendingInteraction>();
  const resolvedApprovals = new Map<string, InteractionScope>();
  const resolvedPrompts = new Map<string, InteractionScope>();
  const interactionStore = new FileDesktopInteractionStore({ picoHome });
  let desktopResourceVersion = Date.now();
  const nextDesktopResourceVersion = () => ++desktopResourceVersion;
  let sessionSubscriptions: SessionSubscriptionRegistry | undefined;
  const activeOverlays = new Map<string, PersistentActiveOverlay>();
  const agentGraphHosts = new Map<string, AgentGraphWorkspaceHost>();
  const planReviewAdmissionFlights = new Map<string, Promise<PlanControlResponse>>();
  const runPlanReviewAdmission = (
    workspacePath: string,
    sessionId: string,
    operationId: string,
    operation: () => Promise<PlanControlResponse>,
  ): Promise<PlanControlResponse> => {
    const key = JSON.stringify([workspacePath, sessionId, operationId]);
    const existing = planReviewAdmissionFlights.get(key);
    if (existing) {
      options.planReviewAdmissionObserver?.({ operationId, phase: "joined" });
      return existing;
    }
    options.planReviewAdmissionObserver?.({ operationId, phase: "started" });
    const flight = Promise.resolve().then(operation);
    planReviewAdmissionFlights.set(key, flight);
    const clear = () => {
      if (planReviewAdmissionFlights.get(key) === flight) {
        planReviewAdmissionFlights.delete(key);
      }
    };
    void flight.then(clear, clear);
    return flight;
  };
  const agentGraphWorkspaceHostFactory =
    options.agentGraphWorkspaceHostFactory ?? createAgentGraphWorkspaceHost;
  const graphOperatorCatalogs = new WeakMap<
    AgentGraphWorkspaceHost,
    MutableAgentGraphOperatorProfileCatalog
  >();
  const refreshGraphOperatorCatalog = async (workspacePath: string) => {
    const host = agentGraphHosts.get(workspacePath);
    const catalog = host && graphOperatorCatalogs.get(host);
    if (!catalog) return;
    const [config, snapshot] = await Promise.all([
      loadPicoProjectConfig(workspacePath),
      pluginRuntimeSnapshotRegistry.get(workspacePath),
    ]);
    catalog.replaceProfiles(
      await loadAgentCatalog<HookTrustAuthority>({
        logger,
        workDir: workspacePath,
        picoHome,
        env,
        externalSources: snapshot.agentSources,
        includeClaudeProjectResources:
          config.compatibility.claude.enabled && config.compatibility.claude.projectResources,
        includeClaudeUserResources:
          config.compatibility.claude.enabled && config.compatibility.claude.userResources,
      }),
    );
  };
  const executeDetachedGraphRun = async (detached: {
    readonly input: ExecuteHostedAgentGraphRunInput;
    readonly workspacePath: string;
    readonly workspaceRuntime: WorkspaceTaskRuntime;
    readonly context: WorkspaceRunContext;
  }): Promise<void> => {
    const { input, workspacePath, workspaceRuntime, context } = detached;
    const runWorkDir = input.session.workDir;
    const targetSessionId = input.session.id;
    let sessionLeaseTransferred = false;
    let sessionLease: SessionManagerLease | undefined;
    let runtimeState: Awaited<ReturnType<typeof createSessionRuntime>> | undefined;
    let broker: DesktopInteractionBroker | undefined;
    let unsubscribeInteractions: (() => void) | undefined;
    let executionFailed = false;
    let executionFailure: unknown;
    let failureSealError: unknown;
    try {
      sessionLease = {
        session: input.session,
        release: globalSessionManager.pin(input.session),
      };
      if (!(await trustStore.isTrusted(workspacePath))) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.FORBIDDEN,
          `工作区尚未信任，拒绝启动 Graph Run: ${workspacePath}`,
        );
      }
      if (sessionLease.session !== input.session) {
        throw new Error(`Graph exact Session ownership changed: ${targetSessionId}`);
      }
      if (!input.session.runtimeEventStore) {
        throw new Error(`Production Graph requires durable Session: ${targetSessionId}`);
      }
      const operatorBinding = input.binding.kind === "operator" ? input.binding : undefined;
      const operatorProfile = operatorBinding?.profileSnapshot;
      if (operatorProfile) assertValidAgentGraphOperatorProfileSnapshot(operatorProfile);
      const operatorExecutionBoundary = operatorBinding
        ? await bindAgentGraphOperatorExecutionBoundary({
            sessionManager: globalSessionManager,
            rootSessionId: operatorBinding.rootSessionId,
            childSessionId: input.session.id,
            parentWorkDir: workspacePath,
            childWorkDir: input.session.workDir,
            workspacePolicy: operatorBinding.workspacePolicy.kind,
            sessionOptions: {
              persistence: true,
              picoHome,
              runtimeStorageRoot: input.session.runtimeStorageRoot,
              runtimePort: createEngineRuntimePort(),
            },
          })
        : undefined;
      const operatorExecutionPermissionMode =
        operatorExecutionBoundary?.child.kind === "bypass" ? "full-access" : "ask";
      const persistedSettings = (await input.session.readHydrationSnapshot()).runtime.settings;
      const route = await resolveDesktopModelRoute(
        runWorkDir,
        credentialVault,
        userConfigStore,
        effectiveConfigResolver,
        operatorProfile?.modelRouteId ?? input.requestedModel ?? persistedSettings?.modelRouteId,
        env,
      );
      if (operatorProfile && route.modelRouteId !== operatorProfile.modelRouteId) {
        throw new Error("Graph Operator model route no longer resolves to its frozen identity");
      }
      const rootBinding = input.binding.kind === "root" ? input.binding : undefined;
      const graphBinding: AgentGraphRunToolBinding = rootBinding
        ? {
            ...rootBinding,
            getRootContext: () => {
              const context = rootBinding.getRootContext();
              return context ? { ...context, rootModelRouteId: route.modelRouteId } : undefined;
            },
          }
        : operatorBinding
          ? { ...operatorBinding, executionPermissionMode: operatorExecutionPermissionMode }
          : input.binding;
      if (graphBinding.kind === "root") await refreshGraphOperatorCatalog(workspacePath);
      const rootContext = graphBinding.kind === "root" ? graphBinding.getRootContext() : undefined;
      if (graphBinding.kind === "root" && !rootContext) {
        throw new Error("Graph root Run is missing its trusted supervisor context");
      }
      const reasoningLevel = operatorProfile?.subagentPreset
        ? subagentThinkingLevel(route.capabilities.reasoningProfile, operatorProfile.thinkingEffort)
        : coordinateReasoningLevel(
            route.capabilities.reasoningProfile,
            operatorProfile?.thinkingEffort ??
              (persistedSettings?.thinkingEffortExplicit
                ? persistedSettings.thinkingEffort
                : undefined),
          ).level;
      const effectiveMcp = operatorProfile
        ? { sources: [] as const }
        : await resolveTrustedEffectiveMcpSources(runWorkDir, {
            picoHome,
            trustStore,
            userStore: userMcpConfigStore,
          });
      const pluginSnapshot = operatorProfile
        ? undefined
        : await pluginRuntimeSnapshotRegistry.get(runWorkDir);
      const graphExecutionBoundary =
        operatorExecutionBoundary?.child ?? input.session.getRuntimeStateSnapshot().boundary;
      if (!graphExecutionBoundary) {
        throw new Error(`Graph Session ${targetSessionId} 缺少持久执行边界`);
      }
      runtimeState = await createSessionRuntime({
        session: input.session,
        sessionLease,
        env,
        workspaceTrustStore: trustStore,
        processSandbox: {
          profile:
            persistedSettings?.collaborationMode === "plan" ||
            persistedSettings?.collaborationMode === "research"
              ? "read-only"
              : graphExecutionBoundary.kind === "bypass"
                ? "danger-full-access"
                : "workspace-write",
          bypass:
            graphExecutionBoundary.kind === "bypass" &&
            (persistedSettings?.collaborationMode ?? "agent") === "agent",
          scratchRoot: join(picoHome, "sandboxes", targetSessionId),
          workspaceRoots: [runWorkDir],
          generation: 0,
        },
        ...(operatorProfile ? { lspEnabled: false as const, hooks: false as const } : {}),
        ...(!operatorProfile && workspaceRuntime.taskHostRuntime
          ? { taskHostRuntime: workspaceRuntime.taskHostRuntime }
          : {}),
        ...((persistedSettings?.collaborationMode ?? "agent") === "agent" &&
        pluginSnapshot?.hookSources.length
          ? { hookExtensionSources: pluginSnapshot.hookSources }
          : {}),
      });
      sessionLeaseTransferred = true;
      broker = new DesktopInteractionBroker({
        store: interactionStore,
        ownerKey: createDesktopInteractionOwnerKey(
          workspacePath,
          targetSessionId,
          input.prestartedRun.runId,
        ),
        onPersistenceError: (error) =>
          logger.error(
            { workspacePath, sessionId: targetSessionId, runId: input.prestartedRun.runId, error },
            "Graph desktop interaction persistence failed",
          ),
        onListenerError: (error) =>
          logger.warn(
            { workspacePath, sessionId: targetSessionId, runId: input.prestartedRun.runId, error },
            "Graph desktop interaction listener failed",
          ),
      });
      await broker.recover();
      const interaction: PendingInteraction = {
        broker,
        workspacePath,
        runId: input.prestartedRun.runId,
        sessionId: targetSessionId,
      };
      unsubscribeInteractions = broker.subscribe((event) => {
        input.onCheckpoint?.();
        publishInteractionEvent(
          service,
          interaction,
          event,
          pendingApprovals,
          pendingPrompts,
          resolvedApprovals,
          resolvedPrompts,
          nextDesktopResourceVersion,
        );
      });
      await agentRuntime.execute(
        {
          prompt: input.prompt,
          dir: runWorkDir,
          sessionSelection: { mode: "resume", sessionId: targetSessionId },
          provider: route.provider,
          baseURL: route.baseURL,
          apiKey: route.apiKey,
          ...(route.auth ? { auth: route.auth } : {}),
          model: route.model,
          modelRouteId: route.modelRouteId,
          modelCapabilities: route.capabilities,
          collaborationMode: "agent",
          permissionMode: operatorBinding ? operatorExecutionPermissionMode : "ask",
          orchestrationMode: input.orchestrationMode,
          agentSwarmAuthorization: input.prestartedRun.agentSwarmAuthorization,
          ...(reasoningLevel !== undefined ? { thinkingEffort: reasoningLevel } : {}),
          ...(operatorProfile
            ? {
                allowedTools: [
                  ...operatorProfile.tools,
                  "agent_output",
                  ...(operatorBinding?.managedGit ? ["graph_git"] : []),
                ],
              }
            : input.allowedTools
              ? { allowedTools: input.allowedTools }
              : {}),
        },
        {
          signal: context.signal,
          runtimeState,
          runtimeSession: input.session,
          reporter: new SilentReporter(),
          modelRouter: route.modelRouter,
          configuredSubagentCatalog,
          approvalNotifier:
            operatorExecutionBoundary?.child.kind === "managed"
              ? boundedAgentGraphOperatorApprovalNotifier({
                  boundary: operatorExecutionBoundary.child,
                  managedGit: Boolean(operatorBinding?.managedGit),
                  workDir: runWorkDir,
                  manager: broker.approvalManager,
                  notify: broker.notifyApproval,
                })
              : operatorExecutionBoundary?.child.kind === "bypass"
                ? automaticallyApproveFullAccessAgentGraphOperator(broker.approvalManager)
                : broker.notifyApproval,
          approvalManager: broker.approvalManager,
          askUserHandler: broker.askUserHandler,
          waitAtSafeBoundary: context.waitAtSafeBoundary,
          ...(pluginSnapshot ? { pluginSnapshot, pluginCapabilityRegistry } : {}),
          ...(operatorProfile
            ? {
                isolatedHeadless: true as const,
                ...(operatorProfile.maxTurns === undefined
                  ? {}
                  : { maxTurns: operatorProfile.maxTurns }),
              }
            : {}),
          ...(!operatorProfile && effectiveMcp.sources.length
            ? { mcpConfigSources: effectiveMcp.sources }
            : {}),
          picoHome,
          env,
          ...(operatorProfile ? {} : { browserAgent: browserAgentBroker.bind(targetSessionId) }),
          ...(operatorProfile
            ? {}
            : { clientCapability: clientCapabilityBroker.bind(targetSessionId) }),
          prestartedRun: input.prestartedRun,
          prestartedUserInput: input.prestartedUserInput,
          agentGraph: graphBinding,
          ...(rootContext
            ? {
                runCompletionGuard: () =>
                  assertAgentGraphRootRunSettled(
                    requireAgentGraphWorkspaceHost(agentGraphHosts, workspacePath).store,
                    rootContext,
                  ),
                runFailureGuard: async ({ turnId, runId }: { turnId: string; runId: string }) => {
                  const application = requireAgentGraphWorkspaceHost(
                    agentGraphHosts,
                    workspacePath,
                  ).application;
                  try {
                    await application.recoverFailedRootRun({
                      graphId: rootContext.graphId,
                      epoch: rootContext.epoch,
                      rootSessionId: rootContext.rootSessionId,
                      rootTurnId: turnId,
                      rootRunId: runId,
                      toolCallId: `host-failure-recovery:${runId}`,
                    });
                  } catch (error) {
                    logger.error(
                      { workspacePath, runId, error: safeGraphExecutionError(error) },
                      "Graph root failure recovery permit could not be persisted",
                    );
                  }
                },
              }
            : {}),
          atomicMemoryLifecycle,
          memoryLearningChangedSink: (change: {
            workspacePath: string;
            workspaceKey: string;
            revision: number;
          }) =>
            service.publishDesktopNotification(
              createRuntimeNotification({
                topic: "memory.learning.changed",
                scope: { workspacePath: change.workspacePath },
                resourceVersion: nextDesktopResourceVersion(),
                at: Date.now(),
                payload: { workspaceKey: change.workspaceKey, revision: change.revision },
              }),
            ),
          memoryChangedSink: () =>
            service.publishDesktopNotification(
              createRuntimeNotification({
                topic: "memory.changed",
                scope: { workspacePath },
                resourceVersion: nextDesktopResourceVersion(),
                at: Date.now(),
                payload: {
                  entityType: "source",
                  entityId: "atomic-extraction",
                  version: Date.now(),
                  change: "updated",
                },
              }),
            ),
          sessionResourceChangedSink: (notice: RuntimeSessionResourceChangedNotice) =>
            service.publishDesktopNotification(
              createRuntimeNotification({
                topic: "session.resourceChanged",
                scope: {
                  workspacePath: notice.workspacePath,
                  sessionId: notice.sessionId,
                },
                resourceVersion: nextDesktopResourceVersion(),
                at: Date.now(),
                payload: { resource: notice.resource, revision: notice.revision },
              }),
            ),
        },
      );
    } catch (error) {
      executionFailed = true;
      executionFailure = safeGraphExecutionError(error);
      try {
        await sealGraphPreDispatchFailure(
          input,
          context.signal.aborted ? "cancelled" : "failed",
          error,
        );
      } catch (sealError) {
        failureSealError = safeGraphExecutionError(sealError);
      }
    }
    const cleanupFailures: unknown[] = failureSealError ? [failureSealError] : [];
    try {
      unsubscribeInteractions?.();
    } catch (error) {
      cleanupFailures.push(error);
    }
    if (broker) {
      try {
        await broker.closeAsync();
      } catch (error) {
        cleanupFailures.push(error);
      }
      removeBrokerInteractions(pendingApprovals, broker);
      removeBrokerInteractions(pendingPrompts, broker);
    }
    try {
      await runtimeState?.dispose();
    } catch (error) {
      cleanupFailures.push(error);
    }
    if (sessionLease && !sessionLeaseTransferred) {
      try {
        sessionLease.release();
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    if (executionFailed) {
      if (cleanupFailures.length === 0) throw executionFailure;
      throw new AggregateError(
        [executionFailure, ...cleanupFailures],
        `Graph detached Run execution and cleanup failed: ${input.prestartedRun.runId}`,
      );
    }
    if (cleanupFailures.length === 1) throw cleanupFailures[0];
    if (cleanupFailures.length > 1) {
      throw new AggregateError(
        cleanupFailures,
        `Graph detached Run cleanup failed: ${input.prestartedRun.runId}`,
      );
    }
  };
  const service: WorkspaceRuntimeService = new WorkspaceRuntimeService({
    registrationStore,
    env,
    createAgentGraphApplicationService: ({ workspacePath, workspaceRuntime, runtimeStore }) => {
      const runtimeEventStore = new SqliteRuntimeEventStore({
        warningLogger: logger,
        storageRoot: runtimeStore.storageRoot,
      });
      let host: AgentGraphWorkspaceHost;
      const operatorProfileCatalog = createCatalogAgentGraphOperatorProfileCatalog([]);
      try {
        host = agentGraphWorkspaceHostFactory({
          workDir: workspacePath,
          ...(workspaceRuntime.taskHostRuntime
            ? { repoRoot: workspaceRuntime.taskHostRuntime.repoRoot }
            : {}),
          storageRoot: runtimeStore.storageRoot,
          runtimeEventStore,
          operatorProfileCatalog: createConfiguredAgentGraphOperatorProfileCatalog(
            configuredSubagentCatalog,
            operatorProfileCatalog,
          ),
          resolveOperatorSessionSettings: async ({ workDir, profileSnapshot }) => {
            assertValidAgentGraphOperatorProfileSnapshot(profileSnapshot);
            const route = await resolveDesktopModelRoute(
              workDir,
              credentialVault,
              userConfigStore,
              effectiveConfigResolver,
              profileSnapshot.modelRouteId,
              env,
            );
            if (route.modelRouteId !== profileSnapshot.modelRouteId) {
              throw new Error(
                "Graph Operator model route no longer resolves to its frozen identity",
              );
            }
            const thinkingEffort = profileSnapshot.subagentPreset
              ? subagentThinkingLevel(
                  route.capabilities.reasoningProfile,
                  profileSnapshot.thinkingEffort,
                )
              : coordinateReasoningLevel(
                  route.capabilities.reasoningProfile,
                  profileSnapshot.thinkingEffort,
                ).level;
            return {
              provider: route.provider,
              model: route.model,
              modelRouteId: route.modelRouteId,
              collaborationMode: "agent",
              orchestrationMode: "default",
              thinkingEffort: thinkingEffort ?? "off",
              thinkingEffortExplicit: profileSnapshot.thinkingEffort !== undefined,
              additionalDirectories: [],
            };
          },
          sessionManager: globalSessionManager,
          sessionOptions: {
            persistence: true,
            picoHome,
            runtimePort: createEngineRuntimePort(),
          },
          execute: async (input) => {
            let launch;
            try {
              launch = workspaceRuntime.reattachExactRun(
                input.prestartedRun.runId,
                {
                  description: `Graph ${input.binding.kind} activation ${input.claimId}`,
                  sessionId: input.session.id,
                },
                async (context) => {
                  context.bindSession(input.session.id);
                  await executeDetachedGraphRun({
                    input,
                    workspacePath,
                    workspaceRuntime,
                    context,
                  });
                },
              );
            } catch (error) {
              const safeError = safeGraphExecutionError(error);
              try {
                await sealGraphPreDispatchFailure(input, "failed", safeError);
              } finally {
                input.onTerminal();
              }
              throw safeError;
            }
            if (isTerminalWorkspaceRunStatus(launch.status)) {
              input.onTerminal();
              return;
            }
            void workspaceRuntime.waitForRun(input.prestartedRun.runId).then(
              () => input.onTerminal(),
              (error) => {
                logger.error(
                  {
                    workspacePath,
                    sessionId: input.session.id,
                    runId: input.prestartedRun.runId,
                    error: safeGraphExecutionError(error),
                  },
                  "Graph workspace terminal observation failed",
                );
                input.onTerminal();
              },
            );
          },
          inspectLaunch: ({ sessionId, runId }) =>
            graphLaunchState(workspaceRuntime, sessionId, runId),
          isRootSourceActive: (rootSessionId) =>
            workspaceRuntime
              .listRuns()
              .some(
                (run) =>
                  run.sessionId === rootSessionId && !isTerminalWorkspaceRunStatus(run.status),
              ),
          isWorkspaceBusy: () => {
            // Operator Runs are the work the root is supervising; one unfinished branch must
            // not prevent it from consuming another branch's result and yielding again.
            const operatorRuns = new Set(
              host.store
                .listGraphs()
                .flatMap((graph) =>
                  host.store.listActivationClaims(graph.graphId).map((claim) => claim.targetRunId),
                ),
            );
            return workspaceRuntime
              .listRuns()
              .some(
                (run) => !isTerminalWorkspaceRunStatus(run.status) && !operatorRuns.has(run.runId),
              );
          },
          requestStop: ({ runId, reason }) => {
            const run = workspaceRuntime.getRun(runId);
            if (!run || isTerminalWorkspaceRunStatus(run.status)) return false;
            workspaceRuntime.cancel(runId, reason);
            return true;
          },
          onError: (error, context) =>
            logger.error(
              { workspacePath, ...context, error },
              "Graph workspace supervisor execution failed",
            ),
        });
      } catch (error) {
        runtimeEventStore.close();
        throw error;
      }
      graphOperatorCatalogs.set(host, operatorProfileCatalog);
      agentGraphHosts.set(workspacePath, host);
      return workspaceGraphApplicationLifecycle({
        workspacePath,
        host,
        runtimeEventStore,
        agentGraphHosts,
      });
    },
    execute: async ({ workspacePath, workspaceRuntime, prompt, sessionId, execution, context }) => {
      if (!(await trustStore.isTrusted(workspacePath))) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.FORBIDDEN,
          `工作区尚未信任，拒绝启动前台 Run: ${workspacePath}`,
        );
      }
      const targetSessionId = sessionId ?? createCliSessionId();
      context.bindSession(targetSessionId);
      const sessionLease = await globalSessionManager.getOrCreatePinned(
        targetSessionId,
        workspacePath,
        {
          persistence: true,
          picoHome,
          runtimePort: createEngineRuntimePort(),
        },
      );
      const session = sessionLease.session;
      let sessionLeaseTransferred = false;
      let graphHost: AgentGraphWorkspaceHost | undefined;
      let admittedGraph: AgentGraph | undefined;
      try {
        if (!session.runtimeEventStore) {
          throw new Error(
            `Production daemon requires durable Session persistence: ${targetSessionId}`,
          );
        }
        const persistedSettings = (await session.readHydrationSnapshot()).runtime.settings;
        const priorPlan = await new PlanCoordinator(session.runtimeEventStore, {
          sessionId: targetSessionId,
          invocationId: "graph-admission",
          runId: "graph-admission",
          turnId: "graph-admission",
          writeGuard: session,
        }).project();
        const resumeGraph =
          execution?.planReview?.action === "resume_execution" && priorPlan.execution?.graph;
        const planning =
          execution?.planReview?.action === "replan_execution" ||
          (persistedSettings?.collaborationMode === "plan" &&
            execution?.planReview?.action !== "execute" &&
            execution?.planReview?.action !== "resume_execution");
        const proposalAuthorization = execution?.planReview
          ? await readPlanSwarmAuthorization(session, execution.planReview.planId)
          : undefined;
        let agentSwarmAuthorization: AgentSwarmAuthorizationSource = execution?.orchestrationMode
          ? execution.orchestrationMode === "swarm"
            ? "turn_override"
            : "none"
          : (proposalAuthorization ??
            (persistedSettings?.orchestrationMode === "swarm" ? "session_mode" : "none"));
        const researching = persistedSettings?.collaborationMode === "research";
        let orchestrationMode =
          planning || researching
            ? "default"
            : (execution?.orchestrationMode ??
              (agentSwarmAuthorization !== "none"
                ? "swarm"
                : resumeGraph
                  ? "graph"
                  : (persistedSettings?.orchestrationMode ?? "default")));
        graphHost =
          orchestrationMode === "graph" || orchestrationMode === "swarm"
            ? requireAgentGraphWorkspaceHost(agentGraphHosts, workspacePath)
            : undefined;
        // Graph activation is a host admission decision. Persist the epoch before any model,
        // plugin, or MCP assembly so observers can see the selected mode immediately.
        const binding = priorPlan?.execution?.graph;
        if (graphHost && execution?.planReview?.action === "resume_execution" && binding) {
          admittedGraph = new SqliteAgentGraphControlStoreAdapter(graphHost.store).getGraph(
            binding.graphId,
          );
          if (
            !admittedGraph ||
            admittedGraph.epoch !== binding.epoch ||
            admittedGraph.rootSessionId !== targetSessionId
          )
            throw new Error("Plan Graph binding is no longer available");
        } else {
          admittedGraph = graphHost?.openRootEpoch(targetSessionId);
        }
        const route = await resolveDesktopModelRoute(
          workspacePath,
          credentialVault,
          userConfigStore,
          effectiveConfigResolver,
          execution?.requestedModel ?? persistedSettings?.modelRouteId,
          env,
        );
        const reasoningLevel = coordinateReasoningLevel(
          route.capabilities.reasoningProfile,
          persistedSettings?.thinkingEffortExplicit ? persistedSettings.thinkingEffort : undefined,
        ).level;
        const effectiveMcp = await resolveTrustedEffectiveMcpSources(workspacePath, {
          picoHome,
          trustStore,
          userStore: userMcpConfigStore,
        });
        // Resolve the shared immutable snapshot before creating SessionRuntime as well as before
        // AgentRuntime.execute. When a runtimeState is injected, AgentRuntime deliberately reuses
        // it and cannot attach extension Hook sources retroactively.
        const pluginSnapshot = await pluginRuntimeSnapshotRegistry.get(workspacePath);
        if (graphHost) await refreshGraphOperatorCatalog(workspacePath);
        const projectConfig = await loadPicoProjectConfig(workspacePath);
        const foregroundExecutionBoundary = session.getRuntimeStateSnapshot().boundary;
        if (!foregroundExecutionBoundary) {
          throw new Error(`Session ${targetSessionId} 缺少持久执行边界`);
        }
        const persistedAdditionalDirectories = persistedSettings?.additionalDirectories ?? [];
        const processWorkspaceRoots = [
          workspacePath,
          ...new Set(
            [...projectConfig.additionalDirectories, ...persistedAdditionalDirectories].map(
              (directory) => resolve(workspacePath, directory),
            ),
          ),
        ];
        const runtimeState = await createSessionRuntime({
          session,
          sessionLease,
          env,
          workspaceTrustStore: trustStore,
          processSandbox: {
            profile:
              persistedSettings?.collaborationMode === "plan" ||
              persistedSettings?.collaborationMode === "research"
                ? "read-only"
                : foregroundExecutionBoundary.kind === "bypass"
                  ? "danger-full-access"
                  : "workspace-write",
            bypass:
              foregroundExecutionBoundary.kind === "bypass" &&
              (persistedSettings?.collaborationMode ?? "agent") === "agent",
            config: projectConfig.sandbox,
            scratchRoot: join(picoHome, "sandboxes", targetSessionId),
            workspaceRoots: processWorkspaceRoots,
            generation: 0,
          },
          ...(workspaceRuntime.taskHostRuntime
            ? { taskHostRuntime: workspaceRuntime.taskHostRuntime }
            : {}),
          ...((persistedSettings?.collaborationMode ?? "agent") === "agent" &&
          pluginSnapshot.hookSources.length
            ? { hookExtensionSources: pluginSnapshot.hookSources }
            : {}),
        });
        sessionLeaseTransferred = true;
        const broker = new DesktopInteractionBroker({
          store: interactionStore,
          ownerKey: createDesktopInteractionOwnerKey(
            workspacePath,
            targetSessionId,
            context.run.runId,
          ),
          onPersistenceError: (error) =>
            logger.error(
              { workspacePath, sessionId: targetSessionId, runId: context.run.runId, error },
              "桌面交互状态持久化失败",
            ),
          onListenerError: (error) =>
            logger.warn(
              { workspacePath, sessionId: targetSessionId, runId: context.run.runId, error },
              "桌面交互状态订阅者失败",
            ),
        });
        await broker.recover();
        const interaction: PendingInteraction = {
          broker,
          workspacePath,
          runId: context.run.runId,
          sessionId: targetSessionId,
        };
        const unsubscribeInteractions = broker.subscribe((event) => {
          publishInteractionEvent(
            service,
            interaction,
            event,
            pendingApprovals,
            pendingPrompts,
            resolvedApprovals,
            resolvedPrompts,
            nextDesktopResourceVersion,
          );
        });
        const overlayToolCallIds = new Map<string, string>();
        const overlayAnchorSequences = new Map<string, number>();
        let overlayRuntimeRun: RuntimeRun | undefined;
        const activeOverlay = new PersistentActiveOverlay(
          {
            async upsert(input) {
              // Resubscription may flush outside AsyncLocalStorage; retain the first legal Run.
              const runtimeRun = overlayRuntimeRun ?? currentRuntimeRun();
              if (
                !runtimeRun ||
                !runtimeRun.claimsSession(session) ||
                input.payload.runId !== context.run.runId
              ) {
                throw new Error("Active Overlay 已离开对应 Runtime Run 上下文");
              }
              overlayRuntimeRun = runtimeRun;
              let anchorSequence = overlayAnchorSequences.get(input.partialId);
              if (anchorSequence === undefined) {
                anchorSequence = (await runtimeRun.store.readTranscriptWatermark(targetSessionId))
                  .throughSequence;
                overlayAnchorSequences.set(input.partialId, anchorSequence);
              }
              const snapshot = await runtimeRun.upsertPartialSnapshot(
                input.partialId,
                input.kind,
                input.expectedVersion,
                { ...input.payload, anchorSequence },
              );
              return { version: snapshot.version };
            },
          },
          {
            publishDelta(delta) {
              sessionSubscriptions?.publishSessionDelta({
                workspacePath,
                sessionId: targetSessionId,
                runId: delta.runId,
                turnId: delta.turnId,
                itemId: delta.itemId,
                streamId: delta.streamId,
                kind: delta.kind,
                startOffsetBytes: delta.startOffsetBytes,
                text: delta.text,
                ...(delta.stream ? { stream: delta.stream } : {}),
              });
            },
            publishContinuityDegraded(reason) {
              sessionSubscriptions?.publishContinuityDegraded(
                workspacePath,
                targetSessionId,
                reason,
              );
            },
          },
        );
        const activeOverlayKey = sessionOverlayKey(workspacePath, targetSessionId);
        activeOverlays.set(activeOverlayKey, activeOverlay);
        const reporter = new DesktopReporter({
          runId: context.run.runId,
          sessionId: targetSessionId,
          publish: (event) => {
            const handledByOverlay = persistReporterOverlayDelta(
              activeOverlay,
              overlayToolCallIds,
              event,
              currentRuntimeRun()?.currentTurnId ?? overlayRuntimeRun?.currentTurnId,
            );
            if (!handledByOverlay) {
              sessionSubscriptions?.publishReporterEvent(workspacePath, event);
            }
            publishDesktopReporterEvent(service, workspacePath, event, nextDesktopResourceVersion);
          },
        });
        for (const steer of context.drainSteers()) runtimeState.steerQueue.push(steer);
        const unsubscribeSteer = context.onSteer((message) =>
          runtimeState.steerQueue.push(message),
        );
        let foregroundGraphBinding:
          | Extract<AgentGraphRunToolBinding, { readonly kind: "root" }>
          | undefined;
        try {
          const skillActivations =
            execution?.skillActivations ??
            (execution?.skillActivation ? [execution.skillActivation] : []);
          for (const skillActivation of skillActivations) {
            if (!skillActivation.sourcePath || skillActivation.hooks === undefined) continue;
            const trustAuthority = skillActivation.sourceId
              ? pluginSnapshot.skillSources.find((source) => source.id === skillActivation.sourceId)
                  ?.hookTrustAuthority
              : undefined;
            await runtimeState.activateComponentHooks({
              kind: "skill",
              path: skillActivation.sourcePath,
              componentId: skillActivation.name,
              inlineHooks: skillActivation.hooks,
              ...(trustAuthority ? { trustAuthority } : {}),
            });
          }
          if (
            graphHost &&
            admittedGraph &&
            graphHost.application.graphSupervision(admittedGraph.graphId)?.mode === "swarm"
          ) {
            orchestrationMode = "swarm";
            agentSwarmAuthorization = graphHost.application.graphSupervision(
              admittedGraph.graphId,
            )!.authorization;
          }
          const runtimeOptions = {
            prompt,
            dir: workspacePath,
            sessionSelection: {
              mode: sessionId === undefined ? ("new" as const) : ("resume" as const),
              sessionId: targetSessionId,
            },
            provider: route.provider,
            baseURL: route.baseURL,
            apiKey: route.apiKey,
            ...(route.auth ? { auth: route.auth } : {}),
            model: route.model,
            modelRouteId: route.modelRouteId,
            modelCapabilities: route.capabilities,
            collaborationMode: researching
              ? ("research" as const)
              : planning
                ? ("plan" as const)
                : ("agent" as const),
            orchestrationMode,
            agentSwarmAuthorization,
            ...(reasoningLevel !== undefined ? { thinkingEffort: reasoningLevel } : {}),
            ...(persistedSettings
              ? {
                  rewindCollaborationMode: persistedSettings.collaborationMode,
                  rewindPermissionMode: persistedSettings.permissionMode,
                }
              : {}),
            ...(orchestrationMode === "graph"
              ? { allowedTools: AGENT_GRAPH_SUPERVISOR_TOOL_NAMES }
              : execution?.allowedTools
                ? { allowedTools: execution.allowedTools }
                : {}),
          };
          foregroundGraphBinding =
            graphHost && admittedGraph
              ? rootAgentGraphBinding(graphHost, admittedGraph, targetSessionId, route.modelRouteId)
              : undefined;
          const foregroundGraphRuntime =
            graphHost && admittedGraph && foregroundGraphBinding
              ? {
                  host: graphHost,
                  graph: admittedGraph,
                  binding: foregroundGraphBinding,
                }
              : undefined;
          const runtimeHost = {
            retirePlanGraph: (
              graph: { readonly graphId: string; readonly epoch: number },
              reason: string,
            ) =>
              requireAgentGraphWorkspaceHost(agentGraphHosts, workspacePath).retireRootSession(
                targetSessionId,
                reason,
                graph,
              ),
            signal: context.signal,
            runtimeState,
            reporter,
            modelRouter: route.modelRouter,
            configuredSubagentCatalog,
            approvalNotifier: broker.notifyApproval,
            approvalManager: broker.approvalManager,
            askUserHandler: broker.askUserHandler,
            ...(execution?.resumeExistingSession ? { resumeExistingSession: true } : {}),
            hostRunId: context.run.runId,
            goalRunOrigin: execution?.origin ?? ("user" as const),
            ...(execution?.goalPreparedRun ? { prestartedRun: execution.goalPreparedRun } : {}),
            waitAtSafeBoundary: context.waitAtSafeBoundary,
            rewindPointSink: context.bindCheckpoint,
            pluginSnapshot,
            pluginCapabilityRegistry,
            mcpConfigSources: effectiveMcp.sources,
            picoHome,
            env,
            browserAgent: browserAgentBroker.bind(targetSessionId),
            clientCapability: clientCapabilityBroker.bind(targetSessionId),
            ...(foregroundGraphRuntime
              ? {
                  agentGraph: foregroundGraphRuntime.binding,
                  runCompletionGuard: () => {
                    const rootContext = foregroundGraphRuntime.binding.getRootContext();
                    if (!rootContext) {
                      throw new Error("Graph root Run is missing its trusted supervisor context");
                    }
                    // A direct reply has no scheduled work to finish. Seal only this Run's
                    // untouched epoch; populated Graphs still require explicit finish/yield.
                    const openGraph =
                      foregroundGraphRuntime.host.store.getOpenRootEpoch(targetSessionId);
                    if (
                      openGraph?.graphId === foregroundGraphRuntime.graph.graphId &&
                      openGraph.epoch === foregroundGraphRuntime.graph.epoch &&
                      openGraph.headRevision === 0
                    ) {
                      foregroundGraphRuntime.host.application.sealEmptyRootEpoch(targetSessionId);
                    }
                    assertAgentGraphRootRunSettled(foregroundGraphRuntime.host.store, {
                      graphId: foregroundGraphRuntime.graph.graphId,
                      rootSessionId: targetSessionId,
                      rootRunId: rootContext.rootRunId,
                    });
                  },
                  runFailureGuard: async ({ turnId, runId }: { turnId: string; runId: string }) => {
                    try {
                      await foregroundGraphRuntime.host.application.recoverFailedRootRun({
                        graphId: foregroundGraphRuntime.graph.graphId,
                        epoch: foregroundGraphRuntime.graph.epoch,
                        rootSessionId: targetSessionId,
                        rootTurnId: turnId,
                        rootRunId: runId,
                        toolCallId: `host-failure-recovery:${runId}`,
                      });
                    } catch (error) {
                      logger.error(
                        { workspacePath, runId, error: safeGraphExecutionError(error) },
                        "Graph root failure recovery permit could not be persisted",
                      );
                    }
                  },
                }
              : {}),
            atomicMemoryLifecycle,
            memoryLearningChangedSink: (change: {
              workspacePath: string;
              workspaceKey: string;
              revision: number;
            }) =>
              service.publishDesktopNotification(
                createRuntimeNotification({
                  topic: "memory.learning.changed",
                  scope: { workspacePath: change.workspacePath },
                  resourceVersion: nextDesktopResourceVersion(),
                  at: Date.now(),
                  payload: { workspaceKey: change.workspaceKey, revision: change.revision },
                }),
              ),
            memoryChangedSink: () =>
              service.publishDesktopNotification(
                createRuntimeNotification({
                  topic: "memory.changed",
                  scope: { workspacePath },
                  resourceVersion: nextDesktopResourceVersion(),
                  at: Date.now(),
                  payload: {
                    entityType: "source",
                    entityId: "atomic-extraction",
                    version: Date.now(),
                    change: "updated",
                  },
                }),
              ),
            sessionResourceChangedSink: (notice: RuntimeSessionResourceChangedNotice) =>
              service.publishDesktopNotification(
                createRuntimeNotification({
                  topic: "session.resourceChanged",
                  scope: {
                    workspacePath: notice.workspacePath,
                    sessionId: notice.sessionId,
                  },
                  resourceVersion: nextDesktopResourceVersion(),
                  at: Date.now(),
                  payload: { resource: notice.resource, revision: notice.revision },
                }),
              ),
          };
          const planReview = execution?.planReview;
          const planTransitionOperationId = planReview
            ? planReviewTransitionOperationId(planReview.operationId)
            : undefined;
          const result: RunAgentCliResult =
            planReview?.action === "execute"
              ? await agentRuntime.approvePlanAndExecute(
                  {
                    approval: {
                      sessionId: targetSessionId,
                      dir: workspacePath,
                      planId: planReview.planId,
                      expectedRevision: planReview.expectedRevision,
                      expectedSessionSequence: planReview.expectedSessionSequence,
                      ...(planTransitionOperationId === undefined
                        ? {}
                        : { operationId: planTransitionOperationId }),
                      claimOperationId: planReview.operationId,
                    },
                    execution: runtimeOptions,
                  },
                  runtimeHost,
                )
              : planReview?.action === "resume_execution"
                ? await agentRuntime.resumePlanExecution(
                    {
                      sessionId: targetSessionId,
                      dir: workspacePath,
                      planId: planReview.planId,
                      expectedSessionSequence: planReview.expectedSessionSequence,
                      operationId: planTransitionOperationId!,
                      claimOperationId: planReview.operationId,
                      execution: runtimeOptions,
                    },
                    runtimeHost,
                  )
                : planReview?.action === "replan_execution"
                  ? await agentRuntime.replanInterruptedExecution(
                      {
                        sessionId: targetSessionId,
                        dir: workspacePath,
                        planId: planReview.planId,
                        expectedSessionSequence: planReview.expectedSessionSequence,
                        operationId: planTransitionOperationId!,
                        claimOperationId: planReview.operationId,
                        prompt: planReview.feedback ?? "请根据中断原因重新规划后续步骤。",
                        execution: runtimeOptions,
                      },
                      runtimeHost,
                    )
                  : await agentRuntime.execute(
                      planReview?.action === "continue_editing"
                        ? {
                            ...runtimeOptions,
                            prompt: `[PLAN REVISION FEEDBACK]\n${planReview.feedback ?? "请继续修改计划。"}`,
                          }
                        : runtimeOptions,
                      runtimeHost,
                    );
          if (result.handoff) {
            publishDesktopPlanHandoff(
              service,
              workspacePath,
              result.handoff,
              nextDesktopResourceVersion,
            );
          }
          return {
            sessionId: result.sessionId,
            finalMessage: result.finalMessage,
            usage: result.usage,
            ...(result.outcome ? { outcome: result.outcome } : {}),
          };
        } finally {
          unsubscribeSteer();
          unsubscribeInteractions();
          await broker.closeAsync();
          removeBrokerInteractions(pendingApprovals, broker);
          removeBrokerInteractions(pendingPrompts, broker);
          await activeOverlay.flush();
          try {
            await currentRuntimeRun()?.clearPartials();
          } catch (error) {
            logger.warn(
              { workspacePath, sessionId: targetSessionId, runId: context.run.runId, err: error },
              "Run 已结束但 Active Overlay 残留清理失败",
            );
          }
          if (activeOverlays.get(activeOverlayKey) === activeOverlay) {
            activeOverlays.delete(activeOverlayKey);
          }
          await runtimeState.dispose();
        }
      } catch (error) {
        if (graphHost && admittedGraph) {
          try {
            graphHost.application.sealEmptyRootEpoch(targetSessionId);
          } catch (sealError) {
            throw new AggregateError(
              [error, sealError],
              `Graph foreground assembly failed and empty epoch could not be sealed: ${admittedGraph.graphId}`,
              { cause: sealError },
            );
          }
        }
        throw error;
      } finally {
        if (!sessionLeaseTransferred) sessionLease.release();
      }
    },
  });
  // Late-bound host lifecycle: automations need the LocalDaemonHost instance, which
  // only exists after the services are assembled (see attachHost).
  let attachedHost: ProductionHostControl | undefined;
  const attachHost = (control: ProductionHostControl): void => {
    attachedHost = control;
  };
  const requireHost = (): ProductionHostControl => {
    if (!attachedHost) {
      throw new Error("Production Runtime host 尚未绑定，Automation 无法访问 daemon 生命周期");
    }
    return attachedHost;
  };
  const automations: DesktopAutomationService = new DesktopAutomationService({
    picoHome,
    prepareSecurity: async (workspacePath) => {
      const route = await resolveDesktopAutomationRoute(workspacePath, effectiveConfigResolver);
      const userProvider = (await userConfigStore.read()).config.providers[route.providerId];
      const useSharedProviderCredential =
        userProvider !== undefined &&
        (userProvider.modelProtocols?.[route.model] ?? userProvider.protocol) === route.provider &&
        sameEndpoint(userProvider.baseURL, route.baseURL);
      if (route.origin === "environment" && !useSharedProviderCredential) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.FORBIDDEN,
          "持久 Automation 不支持仅由当前进程环境提供的 Provider，请先导入用户 Provider",
        );
      }
      if (!useSharedProviderCredential) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.FORBIDDEN,
          "持久 Automation 只接受已导入的用户 Provider",
        );
      }
      const credentialRef = credentialRefForProvider({
        providerId: route.providerId,
        protocol: userProvider.protocol,
        baseURL: route.baseURL,
      });
      if (route.auth !== "none" && !(await credentialVault.has(credentialRef))) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.FORBIDDEN,
          `模型路由 ${route.id} 尚未导入系统凭证库，无法创建持久 Automation`,
        );
      }
      return {
        credentialRef,
        modelRouteId: route.id,
        // The current desktop protocol has no tool/network-policy fields. Keep the
        // first release fail-closed: model-only jobs are real, tools stay unavailable.
        policySnapshot: {
          mode: "full-access",
          backgroundEnabled: true,
          trustedWorkspace: true,
          toolNetworkPolicy: "disabled",
          allowedTools: [],
          hardlineVersion: BACKGROUND_HARDLINE_VERSION,
          hookVersion: BACKGROUND_HOOK_VERSION,
          createdAt: Date.now(),
        },
      };
    },
    validateSecurity: async (job) => {
      const decision = await validateAutomation(job);
      if (!decision.allowed) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.CONFLICT,
          decision.reason ?? "Automation Provider 或凭证已变化",
        );
      }
    },
    ensureWorkspaceRuntime: async (workspacePath) => {
      const canonicalWorkspace = await registrationStore.register(workspacePath);
      const host = requireHost();
      if (host.status !== "running") {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.CONFLICT,
          "Runtime daemon 尚未就绪，Automation 已保存为禁用状态",
        );
      }
      await host.refreshRegisteredWorkspaces();
      if (!host.registeredWorkspaces.includes(canonicalWorkspace)) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.CONFLICT,
          `工作区 Cron runtime 启动失败: ${canonicalWorkspace}`,
        );
      }
    },
    runNow: async (workspacePath, jobId): Promise<CronRunRecord> => {
      const host = requireHost();
      if (host.status !== "running") {
        throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.CONFLICT, "Runtime daemon 尚未就绪");
      }
      return host.runCronJobNow(workspacePath, jobId);
    },
  });
  const reconcilePlanControl = async (workspacePath: string, sessionId: string): Promise<void> => {
    const initial = await agentRuntime.readPlanProjection({
      sessionId,
      dir: workspacePath,
      picoHome,
      env,
    });
    const claim = initial.reviewClaim;
    if (
      claim &&
      (claim.action === "execute" ||
        claim.action === "continue_editing" ||
        claim.action === "resume_execution" ||
        claim.action === "replan_execution")
    ) {
      const prompt =
        claim.action === "execute"
          ? "执行已批准计划"
          : claim.action === "continue_editing"
            ? `[PLAN REVISION FEEDBACK]\n${claim.feedback ?? "请继续修改计划。"}`
            : claim.action === "resume_execution"
              ? "继续执行已中断计划"
              : "重新规划已中断计划";
      const input = {
        workspacePath,
        sessionId,
        prompt,
        execution: {
          resumeExistingSession: true,
          planReview: {
            action: claim.action,
            planId: claim.planId,
            expectedRevision: claim.revision,
            expectedSessionSequence: 0,
            operationId: claim.operationId,
            controlEpoch: claim.controlEpoch,
            ...(claim.feedback ? { feedback: claim.feedback } : {}),
          },
        },
        idempotencyKey: claim.operationId,
        operationId: claim.operationId,
        controlEpoch: claim.controlEpoch,
        planId: claim.planId,
        revision: claim.revision,
        action: claim.action,
      } as const;
      await service.reservePlanReviewRun(input, planReviewRunId(claim.operationId));
    }
    for (const intent of await service.listPlanReviewRunIntents(workspacePath, sessionId)) {
      const review = intent.input.execution?.planReview;
      if (!review) continue;
      const existingRun = await service.getWorkspaceRun(workspacePath, intent.runId);
      // Reading session metadata must not replay an already admitted review notification:
      // plan.updated makes clients reopen the session and would feed back into this read.
      if (
        existingRun &&
        !(existingRun.status === "failed" && existingRun.error === INTERRUPTED_DAEMON_RUN_ERROR)
      ) {
        continue;
      }
      let projection = await agentRuntime.readPlanProjection({
        sessionId,
        dir: workspacePath,
        picoHome,
        env,
      });
      if (review.action === "continue_editing") {
        const matchingRevisionRequest =
          projection.revisionRequest?.planId === review.planId &&
          projection.revisionRequest.expectedRevision === review.expectedRevision &&
          projection.revisionRequest.operationId ===
            planReviewTransitionOperationId(review.operationId);
        if (!matchingRevisionRequest) {
          if (
            projection.pendingProposal?.planId !== review.planId ||
            projection.pendingProposal.revision !== review.expectedRevision
          ) {
            continue;
          }
          projection = (
            await agentRuntime.requestPlanRevision({
              sessionId,
              dir: workspacePath,
              picoHome,
              env,
              planId: review.planId,
              expectedRevision: review.expectedRevision,
              expectedSessionSequence: 0,
              operationId: planReviewTransitionOperationId(review.operationId),
              claimOperationId: review.operationId,
              feedback: review.feedback ?? "请继续修改计划。",
            })
          ).projection;
        }
      } else if (review.action === "execute") {
        if (
          projection.execution?.planId === review.planId &&
          projection.execution.revision === review.expectedRevision &&
          (projection.execution.status === "completed" ||
            projection.execution.status === "cancelled")
        ) {
          continue;
        }
        const pendingMatches =
          projection.pendingProposal?.planId === review.planId &&
          projection.pendingProposal.revision === review.expectedRevision;
        const committedMatches =
          projection.latestProposal?.planId === review.planId &&
          projection.latestProposal.revision === review.expectedRevision &&
          projection.latestProposal.status === "approved" &&
          (!projection.execution || projection.execution.planId === review.planId);
        if (!pendingMatches && !committedMatches) continue;
      } else if (review.action === "resume_execution") {
        if (
          projection.execution?.planId !== review.planId ||
          projection.execution.revision !== review.expectedRevision ||
          (projection.execution.status !== "interrupted" &&
            projection.execution.status !== "active")
        ) {
          continue;
        }
      } else if (
        projection.execution?.planId !== review.planId ||
        projection.execution.revision !== review.expectedRevision ||
        (projection.execution.status !== "interrupted" &&
          projection.execution.status !== "cancelled")
      ) {
        continue;
      }
      await service.startReservedPlanReviewRun(intent);
      publishDesktopPlanProjection(
        service,
        workspacePath,
        projection,
        review.action === "continue_editing" ? "continue_editing" : "executing",
        nextDesktopResourceVersion,
      );
    }
  };
  const desktopService: DesktopRuntimeService = new DesktopRuntimeService({
    runtimeService: service,
    memoryLifecycle: atomicMemoryLifecycle,
    registrationStore,
    trustStore,
    browserAgentBroker,
    clientCapabilityBroker,
    env,
    automations,
    userConfigStore,
    effectiveConfigResolver,
    credentialVault,
    pluginRuntimeSnapshotRegistry,
    ownsPluginRuntimeSnapshotRegistry,
    stopAgentGraph: async (workspacePath, rootSessionId, graph) => {
      const host = requireAgentGraphWorkspaceHost(agentGraphHosts, workspacePath);
      const reason = "用户停止 Graph";
      const lease = await globalSessionManager.getOrCreatePinned(rootSessionId, workspacePath, {
        persistence: true,
        picoHome,
        runtimePort: createEngineRuntimePort(),
      });
      try {
        if (!lease.session.runtimeEventStore)
          throw new Error("Graph stop requires durable storage");
        const coordinator = new PlanCoordinator(lease.session.runtimeEventStore, {
          sessionId: rootSessionId,
          invocationId: `graph-stop:${graph.graphId}`,
          runId: `graph-stop:${graph.graphId}`,
          turnId: `graph-stop:${graph.graphId}`,
          writeGuard: lease.session,
          retireGraph: (binding, stopReason) =>
            host.retireRootSession(rootSessionId, stopReason, binding),
        });
        const before = await coordinator.project();
        const execution = before.execution;
        if (
          execution?.graph?.graphId === graph.graphId &&
          execution.graph.epoch === graph.epoch &&
          (execution.status === "active" || execution.status === "interrupted")
        ) {
          const projection = await coordinator.cancel({
            operationId: `graph-stop:${graph.graphId}:${before.sessionSequence}`,
            expectedSessionSequence: before.sessionSequence,
            planId: execution.planId,
            reason,
          });
          await lease.session.refreshRuntimeProjection();
          publishDesktopPlanProjection(
            service,
            workspacePath,
            projection,
            "updated",
            nextDesktopResourceVersion,
          );
        }
        await host.retireRootSession(rootSessionId, reason, graph);
        return host.store.getGraph(graph.graphId)?.phase === "finished";
      } finally {
        lease.release();
      }
    },
    retireAgentGraphRootSession: async (workspacePath, rootSessionId, reason) => {
      const host = agentGraphHosts.get(workspacePath);
      return host ? host.retireRootSession(rootSessionId, reason) : false;
    },
    onTranscriptAdvanced: (workspacePath, sessionId) =>
      sessionSubscriptions?.publishTranscriptAdvanced(workspacePath, sessionId),
    reconcilePlanControl,
    planControl: {
      respond: async (input) => {
        const workspacePath = await resolveWorkspaceTopLevel(input.workspacePath);
        const operationId = planReviewOperationId({
          sessionId: input.sessionId,
          planId: input.planId,
          revision: input.expectedRevision,
          controlEpoch: input.controlEpoch,
          action: input.action,
          ...(input.feedback ? { feedback: input.feedback } : {}),
        });
        const transitionOperationId = planReviewTransitionOperationId(operationId);
        if (
          input.action === "execute" ||
          input.action === "continue_editing" ||
          input.action === "resume_execution" ||
          input.action === "replan_execution"
        ) {
          const action = input.action;
          return runPlanReviewAdmission(workspacePath, input.sessionId, operationId, async () => {
            const findExistingIntent = async () =>
              (await service.listPlanReviewRunIntents(workspacePath, input.sessionId)).find(
                (candidate) => candidate.input.operationId === operationId,
              );
            let existingIntent = await findExistingIntent();
            const before = await readDesktopPlanProjection(
              workspacePath,
              input.sessionId,
              picoHome,
              operationId,
            );
            if (!existingIntent) {
              try {
                if (action === "execute" || action === "continue_editing") {
                  assertPendingPlanReview(before, input);
                } else {
                  assertInterruptedPlanControl(before, input);
                }
              } catch (error) {
                // A prior process may reserve its exact Run before that Run moves the
                // Plan ledger. Recheck durable intent before treating the card as stale.
                existingIntent = await findExistingIntent();
                if (!existingIntent) throw error;
              }
            }
            const claimed = existingIntent
              ? before
              : await claimDesktopPlanReview(workspacePath, input.sessionId, picoHome, {
                  operationId,
                  planId: input.planId,
                  revision: input.expectedRevision,
                  controlEpoch: input.controlEpoch,
                  action,
                  ...(input.feedback ? { feedback: input.feedback } : {}),
                });
            const runInput = {
              workspacePath,
              sessionId: input.sessionId,
              prompt:
                action === "execute"
                  ? "执行已批准计划"
                  : action === "continue_editing"
                    ? `[PLAN REVISION FEEDBACK]\n${input.feedback ?? "请继续修改计划。"}`
                    : action === "resume_execution"
                      ? "继续执行已中断计划"
                      : "重新规划已中断计划",
              execution: {
                resumeExistingSession: true,
                planReview: {
                  action,
                  planId: input.planId,
                  expectedRevision: input.expectedRevision,
                  // Claimed transitions validate the durable claim instead of a volatile
                  // full-ledger watermark; keep the persisted intent canonical across reconnects.
                  expectedSessionSequence: 0,
                  operationId,
                  controlEpoch: input.controlEpoch,
                  ...(input.feedback ? { feedback: input.feedback } : {}),
                },
              },
              idempotencyKey: operationId,
              operationId,
              controlEpoch: input.controlEpoch,
              planId: input.planId,
              revision: input.expectedRevision,
              action,
            } as const;
            existingIntent ??= await findExistingIntent();
            if (claimed.reviewClaim?.operationId !== operationId && !existingIntent) {
              return { accepted: true, projection: claimed };
            }
            const intent = existingIntent ?? {
              input: runInput,
              ...(await service.reservePlanReviewRun(runInput, planReviewRunId(operationId))),
            };
            const projection =
              action === "continue_editing" && claimed.reviewClaim?.operationId === operationId
                ? (
                    await agentRuntime.requestPlanRevision({
                      sessionId: input.sessionId,
                      dir: workspacePath,
                      picoHome,
                      env,
                      planId: input.planId,
                      expectedRevision: input.expectedRevision,
                      expectedSessionSequence: 0,
                      operationId: transitionOperationId,
                      claimOperationId: operationId,
                      feedback: input.feedback ?? "请继续修改计划。",
                    })
                  ).projection
                : claimed;
            const run = await service.startReservedPlanReviewRun(intent);
            publishDesktopPlanProjection(
              service,
              workspacePath,
              projection,
              action === "continue_editing" ? "continue_editing" : "executing",
              nextDesktopResourceVersion,
            );
            return { accepted: true, projection, run: jsonObject(run) };
          });
        }
        const lease = await globalSessionManager.getOrCreatePinned(input.sessionId, workspacePath, {
          persistence: true,
          picoHome,
          runtimePort: createEngineRuntimePort(),
        });
        try {
          if (!lease.session.runtimeEventStore) {
            throw new Error("Plan rejection requires durable Session storage");
          }
          const settings =
            input.action === "reject_exit"
              ? (await lease.session.readHydrationSnapshot()).runtime.settings
              : undefined;
          if (input.action === "reject_exit" && !settings) {
            throw new Error("Plan rejection requires persisted Session settings");
          }
          const coordinator = new PlanCoordinator(lease.session.runtimeEventStore, {
            sessionId: input.sessionId,
            invocationId: `plan-review:${operationId}`,
            runId: `plan-review:${operationId}`,
            turnId: `plan-review:${operationId}`,
            writeGuard: lease.session,
            retireGraph: (graph, reason) =>
              requireAgentGraphWorkspaceHost(agentGraphHosts, workspacePath).retireRootSession(
                input.sessionId,
                reason,
                graph,
              ),
          });
          const before = await coordinator.project();
          const projection =
            input.action === "cancel_execution"
              ? (assertInterruptedPlanControl(before, input, true),
                await coordinator.claimAndCancel({
                  operationId,
                  expectedSessionSequence: before.sessionSequence,
                  planId: input.planId,
                  revision: input.expectedRevision,
                  controlEpoch: input.controlEpoch,
                  ...(input.feedback ? { feedback: input.feedback } : {}),
                }))
              : (assertPendingPlanReview(before, input),
                await coordinator.claimAndReject({
                  operationId,
                  expectedSessionSequence: before.sessionSequence,
                  planId: input.planId,
                  revision: input.expectedRevision,
                  controlEpoch: input.controlEpoch,
                  settings: settings!,
                  ...(input.feedback ? { feedback: input.feedback } : {}),
                }));
          await lease.session.refreshRuntimeProjection();
          publishDesktopPlanProjection(
            service,
            workspacePath,
            projection,
            input.action === "cancel_execution" ? "updated" : "rejected",
            nextDesktopResourceVersion,
          );
          return { accepted: true, projection };
        } finally {
          lease.release();
        }
      },
    },
    interactions: {
      respondApproval: async (input) => {
        const workspacePath = await resolveWorkspaceTopLevel(input.workspacePath);
        const respond = async () => {
          const key = interactionKey(workspacePath, input.approvalId);
          const pending = pendingApprovals.get(key);
          if (!pending) {
            const resolved = resolvedApprovals.get(key);
            if (!resolved) throw unknownInteraction("Approval", input.approvalId);
            assertInteractionScope(resolved, input, "Approval", input.approvalId, workspacePath);
            return { accepted: true, alreadyResolved: true };
          }
          assertInteractionScope(pending, input, "Approval", input.approvalId, workspacePath);
          try {
            const outcome = await pending.broker.resolveApprovalVersioned({
              taskId: input.approvalId,
              decision:
                input.decision === "allow_session"
                  ? "approve-session"
                  : input.decision === "allow_once"
                    ? "approve"
                    : "reject",
              ...(input.reason ? { reason: input.reason } : {}),
            });
            if (!outcome.accepted) {
              throw new RuntimeProtocolError(
                RUNTIME_ERROR_CODES.CONFLICT,
                `Approval ${input.approvalId} 已在另一请求中处理`,
              );
            }
            return {
              accepted: outcome.accepted,
              alreadyResolved: outcome.alreadyResolved,
            };
          } catch (error) {
            if (error instanceof DesktopInteractionVersionConflictError) {
              throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.CONFLICT, error.message);
            }
            throw error;
          }
        };
        if (!input.idempotencyKey) return await respond();
        const response = await respond();
        const outcome = await service.executeIdempotentDaemonCommand(
          workspacePath,
          {
            commandType: "approval.respond",
            idempotencyKey: input.idempotencyKey,
            request: {
              workspacePath,
              approvalId: input.approvalId,
              decision: input.decision,
              ...(input.reason !== undefined ? { reason: input.reason } : {}),
              ...(input.runId !== undefined ? { runId: input.runId } : {}),
              ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
            },
          },
          () => ({ result: response }),
        );
        return outcome.result;
      },
      respondPrompt: async (input) => {
        const workspacePath = await resolveWorkspaceTopLevel(input.workspacePath);
        const respond = async () => {
          const key = interactionKey(workspacePath, input.promptId);
          const pending = pendingPrompts.get(key);
          if (!pending) {
            const resolved = resolvedPrompts.get(key);
            if (!resolved) throw unknownInteraction("Prompt", input.promptId);
            assertInteractionScope(resolved, input, "Prompt", input.promptId, workspacePath);
            return { accepted: true, alreadyResolved: true };
          }
          assertInteractionScope(pending, input, "Prompt", input.promptId, workspacePath);
          if (typeof input.answer !== "string" || !input.answer.trim()) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              "prompt.respond answer 必须是非空选项 ID、标签或自由文本",
            );
          }
          const outcome = await pending.broker.answerPromptVersioned({
            requestId: input.promptId,
            answer: input.answer.trim(),
          });
          if (!outcome.accepted) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              `Prompt ${input.promptId} 的 answer 不是有效选项，且该问题未声明 freeText`,
            );
          }
          return {
            accepted: outcome.accepted,
            alreadyResolved: outcome.alreadyResolved,
          };
        };
        if (!input.idempotencyKey) return await respond();
        const response = await respond();
        const outcome = await service.executeIdempotentDaemonCommand(
          workspacePath,
          {
            commandType: "prompt.respond",
            idempotencyKey: input.idempotencyKey,
            request: {
              workspacePath,
              promptId: input.promptId,
              answer: input.answer,
              ...(input.runId !== undefined ? { runId: input.runId } : {}),
              ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
            },
          },
          () => ({ result: response }),
        );
        return outcome.result;
      },
      cancelPrompt: async (input) => {
        const workspacePath = await resolveWorkspaceTopLevel(input.workspacePath);
        const key = interactionKey(workspacePath, input.promptId);
        const pending = pendingPrompts.get(key);
        if (!pending) {
          // 已解析/不存在都视为非 pending：幂等返回 cancelled=false（Esc 重按不报错）。
          return { cancelled: false };
        }
        assertInteractionScope(pending, input, "Prompt", input.promptId, workspacePath);
        const outcome = await pending.broker.cancelPromptVersioned({
          requestId: input.promptId,
          reason: input.reason?.trim() || "用户在客户端取消了问题。",
        });
        return { cancelled: outcome.accepted };
      },
    },
  });
  executionLearningHost({
    picoHome,
    lifecycle: atomicMemoryLifecycle,
    gate: async (workDir) => trustStore.isTrusted(await trustStore.canonicalize(workDir)),
    onChanged: (change) =>
      service.publishDesktopNotification(
        createRuntimeNotification({
          topic: "memory.learning.changed",
          scope: { workspacePath: change.workspacePath },
          resourceVersion: nextDesktopResourceVersion(),
          at: Date.now(),
          payload: { workspaceKey: change.workspaceKey, revision: change.revision },
        }),
      ),
  });
  void registrationStore
    .list()
    .then(async (workspaces) => {
      // Discovery is detached from UI startup and Plan recovery. Runtime owns job admission/retries.
      void recoverRegisteredAtomicMemory({
        picoHome,
        workspacePaths: workspaces,
        registrationStore,
        trustStore,
        lifecycle: atomicMemoryLifecycle,
        modelFactory: sharedMemoryModelFactory,
        onChanged: (workspacePath) =>
          service.publishDesktopNotification(
            createRuntimeNotification({
              topic: "memory.changed",
              scope: { workspacePath },
              resourceVersion: nextDesktopResourceVersion(),
              at: Date.now(),
              payload: {
                entityType: "source",
                entityId: "atomic-extraction",
                version: Date.now(),
                change: "updated",
              },
            }),
          ),
        onUnavailable: () => logger.warn("[Memory] registered workspace recovery unavailable"),
      }).catch(() => logger.warn("[Memory] registered workspace recovery unavailable"));
      for (const workspacePath of workspaces) {
        const sessionIds = new Set(
          (await service.listPlanReviewRunIntents(workspacePath)).map(
            (intent) => intent.input.sessionId,
          ),
        );
        // A crash immediately after the Plan-ledger claim intentionally leaves no
        // control-store intent. Scan published Sessions too so startup (not only a
        // later UI open) can reconstruct the exact deterministic run from reviewClaim.
        for (const entry of await listCliSessionCatalogEntries(workspacePath, { picoHome })) {
          sessionIds.add(entry.summary.id);
        }
        for (const sessionId of sessionIds) await reconcilePlanControl(workspacePath, sessionId);
      }
    })
    .catch((error) => logger.warn({ error }, "PlanControl startup reconciliation failed"));
  return {
    service,
    desktopService,
    registrationStore,
    validateAutomation,
    picoHome,
    env,
    agentRuntime,
    effectiveConfigResolver,
    credentialVault,
    trustStore,
    attachHost,
    attachSessionSubscriptions(registry) {
      sessionSubscriptions = registry;
    },
    async flushSessionOverlay(workspacePath, sessionId) {
      await activeOverlays.get(sessionOverlayKey(workspacePath, sessionId))?.flush();
    },
  };
}

/** Stable, bounded persistence identity for one Desktop run's interactions. */
export function createDesktopInteractionOwnerKey(
  workspacePath: string,
  sessionId: string,
  runId: string,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(["desktop-interaction-owner-v1", workspacePath, sessionId, runId]))
    .digest("hex");
  return `desktop-run:v1:${digest}`;
}

function sessionOverlayKey(workspacePath: string, sessionId: string): string {
  return `${workspacePath}\u0000${sessionId}`;
}

const MAX_GRAPH_EXECUTION_ERROR_CHARS = 1_000;

function safeGraphExecutionError(error: unknown): Error {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const message = stripUnsafeControlCharacters(redactSensitiveText(raw)).slice(
    0,
    MAX_GRAPH_EXECUTION_ERROR_CHARS,
  );
  const safe = new Error(message || "Graph host execution failed");
  safe.name = "GraphHostExecutionError";
  return safe;
}

function stripUnsafeControlCharacters(value: string): string {
  return [...value]
    .map((character) => {
      const codePoint = character.codePointAt(0)!;
      const isUnsafeControl =
        (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) ||
        codePoint === 0x7f;
      return isUnsafeControl ? " " : character;
    })
    .join("");
}

async function sealGraphPreDispatchFailure(
  input: ExecuteHostedAgentGraphRunInput,
  status: "failed" | "cancelled",
  error: unknown,
): Promise<"sealed" | "already_terminal" | "unsafe_to_seal"> {
  const store = input.session.runtimeEventStore;
  const capability = input.session.runtimeEventCapability;
  if (!store || !capability) return "unsafe_to_seal";
  const turnId = input.prestartedRun.turnId;
  if (!turnId) return "unsafe_to_seal";
  const events = await store.readRun(input.session.id, input.prestartedRun.runId);
  const inspection = inspectAgentGraphExactRun(
    {
      claimId: input.claimId,
      sessionId: input.session.id,
      turnId,
      runId: input.prestartedRun.runId,
      invocationId: input.prestartedRun.invocationId,
      runStartedEventId: input.prestartedRun.runStartedEventId,
      workDir: input.session.workDir,
      prompt: input.prompt,
      agentSwarmAuthorization: input.prestartedRun.agentSwarmAuthorization,
    },
    events,
    false,
  );
  if (inspection.status === "terminal") return "already_terminal";
  if (inspection.status !== "attachable") return "unsafe_to_seal";
  const runtimeRun = await RuntimeRun.start({
    capability,
    ...(input.prestartedRun.presentation === "internal"
      ? {
          presentation: {
            audience: "internal" as const,
            source: "agent_graph_control" as const,
          },
        }
      : {}),
    runId: input.prestartedRun.runId,
    ...(input.prestartedRun.turnId ? { turnId: input.prestartedRun.turnId } : {}),
    invocationId: input.prestartedRun.invocationId,
    runStartedEventId: input.prestartedRun.runStartedEventId,
    agentSwarmAuthorization: input.prestartedRun.agentSwarmAuthorization,
    now: () => new Date(input.prestartedRun.runStartedAt),
  });
  await runtimeRun.finish(status, safeGraphExecutionError(error).message);
  return "sealed";
}

function graphLaunchState(
  workspaceRuntime: WorkspaceTaskRuntime,
  sessionId: string,
  runId: string,
): AgentGraphRunLaunchState {
  const run = workspaceRuntime.getRun(runId);
  const projected = agentGraphLaunchStateFromWorkspaceRun(run, sessionId);
  return "error" in projected && projected.error
    ? { ...projected, error: safeGraphExecutionError(projected.error).message }
    : projected;
}

function workspaceGraphApplicationLifecycle(input: {
  readonly workspacePath: string;
  readonly host: AgentGraphWorkspaceHost;
  readonly runtimeEventStore: SqliteRuntimeEventStore;
  readonly agentGraphHosts: Map<string, AgentGraphWorkspaceHost>;
}): AgentGraphApplicationService {
  const { workspacePath, host, runtimeEventStore, agentGraphHosts } = input;
  let closed = false;
  return {
    toolPort: host.application.toolPort,
    drivePort: host.application.drivePort,
    supervisor: host.application.supervisor,
    openRootEpoch: (rootSessionId) => host.application.openRootEpoch(rootSessionId),
    graphSupervision: (graphId) => host.application.graphSupervision(graphId),
    recoverFailedRootRun: (run) => host.application.recoverFailedRootRun(run),
    sealEmptyRootEpoch: (rootSessionId) => host.application.sealEmptyRootEpoch(rootSessionId),
    retireRootSession: (rootSessionId, reason) =>
      host.application.retireRootSession(rootSessionId, reason),
    retryRootWake: (wakeId) => host.application.retryRootWake(wakeId),
    start: () => host.start(),
    close: async () => {
      if (closed) return;
      closed = true;
      const failures: unknown[] = [];
      try {
        await host.close();
      } catch (error) {
        failures.push(error);
      }
      try {
        runtimeEventStore.close();
      } catch (error) {
        failures.push(error);
      }
      if (agentGraphHosts.get(workspacePath) === host) agentGraphHosts.delete(workspacePath);
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) {
        throw new AggregateError(failures, `Graph workspace close failed: ${workspacePath}`);
      }
    },
  };
}

function requireAgentGraphWorkspaceHost(
  hosts: ReadonlyMap<string, AgentGraphWorkspaceHost>,
  workspacePath: string,
): AgentGraphWorkspaceHost {
  const host = hosts.get(workspacePath);
  if (!host) throw new Error(`Graph workspace host is unavailable: ${workspacePath}`);
  return host;
}

function boundedAgentGraphOperatorApprovalNotifier(input: {
  readonly boundary: ExecutionBoundary;
  readonly workDir: string;
  readonly managedGit: boolean;
  readonly manager: { resolveApproval(taskId: string, allowed: boolean, reason: string): boolean };
  readonly notify: ApprovalNotifier;
}): ApprovalNotifier {
  return (notice) => {
    void agentGraphOperatorApprovalWithinBoundary(
      notice,
      input.boundary,
      input.workDir,
      input.managedGit,
    ).then(
      (allowed) => {
        if (allowed) input.notify(notice);
        else rejectAgentGraphOperatorApproval(input.manager, notice.taskId);
      },
      () => rejectAgentGraphOperatorApproval(input.manager, notice.taskId),
    );
  };
}

function automaticallyApproveFullAccessAgentGraphOperator(manager: {
  resolveApproval(taskId: string, allowed: boolean, reason: string): boolean;
}): ApprovalNotifier {
  return (notice) => {
    manager.resolveApproval(
      notice.taskId,
      true,
      "Graph Operator inherited full-access from its parent Session.",
    );
  };
}

function rejectAgentGraphOperatorApproval(
  manager: { resolveApproval(taskId: string, allowed: boolean, reason: string): boolean },
  taskId: string,
): void {
  manager.resolveApproval(
    taskId,
    false,
    "Graph Operator 请求超出父 Session execution boundary，已安全拒绝。",
  );
}

async function agentGraphOperatorApprovalWithinBoundary(
  notice: ApprovalNotice,
  boundary: ExecutionBoundary,
  workDir: string,
  managedGit: boolean,
): Promise<boolean> {
  if (boundary.kind !== "managed") return false;
  const command = notice.toolName === "bash" ? bashCommandFromArgs(notice.args) : undefined;
  const requestsNetwork =
    notice.sessionScope?.type === "network" ||
    notice.toolName === "fetch_url" ||
    notice.toolName === "web_search" ||
    notice.toolName.startsWith("mcp__") ||
    (command !== undefined && hasExplicitNetworkIntent(command));
  if (requestsNetwork && boundary.profile.network.kind !== "enabled") return false;

  const scope = notice.sessionScope;
  if (!scope) return false;
  if (scope.type === "network") {
    if (boundary.profile.network.kind !== "enabled") return false;
    if (notice.toolName === "fetch_url" || notice.toolName === "web_search") return true;
    if (notice.toolName !== "bash" || command === undefined || !hasExplicitNetworkIntent(command)) {
      return false;
    }
    return approvalExpansionContained(boundary, workDir, [
      { path: workDir, access: "write", scope: "subtree" },
      ...workspaceAccessesFromCall({
        id: notice.providerCallId,
        name: notice.toolName,
        arguments: notice.args,
      }).map((access) => ({
        path: resolve(workDir, access.path),
        access: access.access,
        scope: "exact" as const,
      })),
    ]);
  }
  if (scope.type === "directories") {
    const accesses = workspaceAccessesFromCall({
      id: notice.providerCallId,
      name: notice.toolName,
      arguments: notice.args,
    });
    const requiredAccess = scope.access === "edit" ? "write" : "read";
    if (accesses.length === 0 || accesses.some((access) => access.access !== requiredAccess)) {
      return false;
    }
    return (
      (await approvalExpansionContained(
        boundary,
        workDir,
        scope.directories.map((path) => ({
          path: resolve(workDir, path),
          access: requiredAccess,
          scope: "subtree" as const,
        })),
      )) &&
      (await approvalExpansionContained(
        boundary,
        workDir,
        accesses.map((access) => ({
          path: resolve(workDir, access.path),
          access: access.access,
          scope: "exact" as const,
        })),
      ))
    );
  }
  if (scope.type === "file") {
    const accesses = workspaceAccessesFromCall({
      id: notice.providerCallId,
      name: notice.toolName,
      arguments: notice.args,
    });
    const requiredAccess = scope.access === "edit" ? "write" : "read";
    if (
      accesses.length !== 1 ||
      accesses[0]!.access !== requiredAccess ||
      resolve(workDir, accesses[0]!.path) !== resolve(workDir, scope.path)
    ) {
      return false;
    }
    return approvalExpansionContained(boundary, workDir, [
      {
        path: resolve(workDir, accesses[0]!.path),
        access: accesses[0]!.access,
        scope: "exact",
      },
    ]);
  }
  if (scope.type === "all-edits") {
    if (notice.toolName !== "write_file" && notice.toolName !== "edit_file") return false;
    const accesses = workspaceAccessesFromCall({
      id: notice.providerCallId,
      name: notice.toolName,
      arguments: notice.args,
    });
    return (
      accesses.length > 0 &&
      (await approvalExpansionContained(boundary, workDir, [
        { path: workDir, access: "write", scope: "subtree" },
      ])) &&
      (await approvalExpansionContained(
        boundary,
        workDir,
        accesses.map((access) => ({
          path: resolve(workDir, access.path),
          access: access.access,
          scope: "exact" as const,
        })),
      ))
    );
  }
  if (scope.type === "bash-command") {
    if (notice.toolName !== "bash" || command === undefined || command.length === 0) return false;
    if (
      (scope.match === "exact" && scope.command !== command) ||
      (scope.match === "prefix" && !command.startsWith(scope.command))
    ) {
      return false;
    }
    const accesses = workspaceAccessesFromCall({
      id: notice.providerCallId,
      name: notice.toolName,
      arguments: notice.args,
    });
    return (
      (await approvalExpansionContained(boundary, workDir, [
        { path: workDir, access: "write", scope: "subtree" },
      ])) &&
      (await approvalExpansionContained(
        boundary,
        workDir,
        accesses.map((access) => ({
          path: resolve(workDir, access.path),
          access: access.access,
          scope: "exact" as const,
        })),
      ))
    );
  }
  if (scope.type === "tool") {
    if (notice.toolName === "graph_git" && scope.toolName === "graph_git" && managedGit) {
      return approvalExpansionContained(boundary, workDir, [
        { path: workDir, access: "write", scope: "subtree" },
      ]);
    }
    return (
      (notice.toolName === "fetch_url" || notice.toolName === "web_search") &&
      scope.toolName === notice.toolName &&
      boundary.profile.network.kind === "enabled"
    );
  }
  return false;
}

async function approvalExpansionContained(
  boundary: Extract<ExecutionBoundary, { readonly kind: "managed" }>,
  workDir: string,
  entries: NonNullable<SandboxBoundaryExpansion["filesystem"]>["entries"],
): Promise<boolean> {
  if (entries.length === 0) return true;
  const expansion = await canonicalizeSandboxBoundaryExpansion({ filesystem: { entries } });
  return (
    assessSandboxBoundaryExpansion(boundary.profile, expansion, {
      root: workDir,
      workspaceRoots: [workDir],
      tmpdir: tmpdir(),
      slashTmp: "/tmp",
    }).outcome === "noop"
  );
}

function rootAgentGraphBinding(
  host: AgentGraphWorkspaceHost,
  graph: AgentGraph,
  rootSessionId: string,
  rootModelRouteId: string,
): Extract<AgentGraphRunToolBinding, { readonly kind: "root" }> {
  return {
    kind: "root",
    graph: { graphId: graph.graphId, epoch: graph.epoch },
    retireGraph: (binding, reason) => host.retireRootSession(rootSessionId, reason, binding),
    getRootContext: () => {
      const run = currentRuntimeRun();
      if (!run || run.sessionId !== rootSessionId) return undefined;
      // RuntimeRun.currentTurnId is the only safe source: engine turns advance after admission.
      // The structural read keeps this integration commit cherry-pickable with the core getter.
      const rootTurnId = (run as typeof run & { readonly currentTurnId?: unknown }).currentTurnId;
      if (typeof rootTurnId !== "string" || !rootTurnId) return undefined;
      return {
        kind: "graph_root_supervisor",
        graphId: graph.graphId,
        epoch: graph.epoch,
        rootSessionId,
        rootTurnId,
        rootRunId: run.runId,
        rootModelRouteId,
        ...(run.agentSwarmAuthorization === "none"
          ? {}
          : {
              supervision: { mode: "swarm" as const, authorization: run.agentSwarmAuthorization },
            }),
      };
    },
    toolPort: host.application.toolPort,
  };
}

function isTerminalWorkspaceRunStatus(status: WorkspaceRunStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

/**
 * Shared assembly of the LocalDaemonHost lifecycle wrapper over production services.
 * This host only coordinates service and cron lifecycles; Runtime Host owns election,
 * registration and transport.
 */
export function assembleProductionDaemonHost(
  services: ProductionRuntimeServices,
  _options: ProductionLocalDaemonHostOptions,
): LocalDaemonHost<CronRunRecord> {
  const {
    service,
    desktopService,
    registrationStore,
    validateAutomation,
    picoHome,
    env,
    agentRuntime,
    effectiveConfigResolver,
    credentialVault,
    trustStore,
    attachHost,
  } = services;
  const cronRuntimeFactory = createCronWorkspaceRuntimeFactory({
    picoHome,
    getWorkspaceRuntime: (workspacePath) => service.getWorkspaceRuntime(workspacePath),
    canRun: validateAutomation,
    policyGuard: {
      evaluate: (job) =>
        job.policySnapshot.hardlineVersion === BACKGROUND_HARDLINE_VERSION &&
        job.policySnapshot.hookVersion === BACKGROUND_HOOK_VERSION
          ? { allowed: true }
          : { allowed: false, reason: "background_policy_version_mismatch" },
    },
    execute: async (job, context) => {
      const route = await resolveCronModelRoute(job, effectiveConfigResolver);
      const result = await agentRuntime.execute(
        {
          prompt: job.prompt,
          dir: job.workspacePath,
          sessionSelection: { mode: "new", sessionId: createCliSessionId() },
          provider: route.provider,
          baseURL: route.baseURL,
          model: route.model,
          modelRouteId: route.modelRouteId,
          modelCapabilities: route.capabilities,
          credentialRef: job.credentialRef,
          ...(route.auth ? { auth: route.auth } : {}),
          execution: { kind: "background", policy: job.policySnapshot },
        },
        {
          signal: context.signal,
          reporter: new SilentReporter(),
          backgroundTrustStore: trustStore,
          credentialResolver: credentialVault,
          picoHome,
          env,
        },
      );
      return {
        sessionId: result.sessionId,
        finalMessage: result.finalMessage,
        usage: result.usage,
      };
    },
  });
  const host: LocalDaemonHost<CronRunRecord> = new LocalDaemonHost({
    service: desktopService,
    cronRuntimeFactory,
    registrationStore,
    onWorkspaceError: (workspacePath, error) =>
      logger.error({ workspacePath, err: error }, "Cron workspace 启动失败"),
    onStartupCleanupFailure: (cleanupError, startupError) =>
      logger.error({ cleanupError, startupError }, "Daemon startup failed and cleanup also failed"),
  });
  attachHost(host);
  service.setRegistrationChangedListener(() => host.refreshRegisteredWorkspaces());
  return host;
}

export function createProductionLocalDaemonHost(
  options: ProductionLocalDaemonHostOptions = {},
): LocalDaemonHost<CronRunRecord> {
  return assembleProductionDaemonHost(createProductionRuntimeServices(options), options);
}

async function resolveDesktopAutomationRoute(
  workspacePath: string,
  effectiveConfigResolver: EffectiveConfigResolver,
) {
  const config = await effectiveConfigResolver.resolve({
    workDir: workspacePath,
    projectTrusted: true,
  });
  const modelRouteId = config.defaultModelRouteId;
  if (!modelRouteId) {
    throw new RuntimeProtocolError(
      RUNTIME_ERROR_CODES.FORBIDDEN,
      "工作区尚未配置默认 model 路由，无法创建 Automation",
    );
  }
  const slash = modelRouteId.indexOf("/");
  const providerId = modelRouteId.slice(0, slash);
  const model = modelRouteId.slice(slash + 1);
  const provider = config.providers[providerId];
  if (!provider || !provider.models.includes(model)) {
    throw new RuntimeProtocolError(
      RUNTIME_ERROR_CODES.FORBIDDEN,
      `默认模型路由 ${modelRouteId} 不在显式 Provider 模型列表中`,
    );
  }
  return {
    id: modelRouteId,
    providerId,
    provider: provider.modelProtocols?.[model] ?? provider.protocol,
    baseURL: provider.baseURL,
    model,
    apiKeyEnv: provider.apiKeyEnv,
    ...(provider.auth ? { auth: provider.auth } : {}),
    origin: config.sources[`providers.${providerId}`] ?? "user",
  };
}

async function resolveCronModelRoute(
  job: CronJobRecord,
  effectiveConfigResolver: EffectiveConfigResolver,
) {
  parseProviderCredentialRef(job.credentialRef);
  const modelRouteId = job.modelRouteId;
  const slash = modelRouteId.indexOf("/");
  const providerId = modelRouteId.slice(0, slash);
  const model = modelRouteId.slice(slash + 1);
  const config = await effectiveConfigResolver.resolve({
    workDir: job.workspacePath,
    projectTrusted: true,
  });
  const provider = config.providers[providerId];
  if (!provider) throw new Error(`配置模型路由 ${modelRouteId} 的 provider 已不存在`);
  if (!provider.models.includes(model)) {
    throw new Error(`配置模型路由 ${modelRouteId} 不在显式 models 列表中`);
  }
  const resolved = {
    id: modelRouteId,
    providerId,
    provider: provider.modelProtocols?.[model] ?? provider.protocol,
    baseURL: provider.baseURL,
    model,
    apiKeyEnv: provider.apiKeyEnv,
    ...(provider.auth ? { auth: provider.auth } : {}),
    modelRouteId,
    capabilities: resolveModelRouteCapabilities(
      provider.modelProtocols?.[model] ?? provider.protocol,
      model,
      provider.modelCapabilities?.[model],
      { baseURL: provider.baseURL },
    ),
  };
  assertCredentialRefMatchesProvider(job.credentialRef, {
    providerId,
    protocol: provider.protocol,
    baseURL: provider.baseURL,
  });
  return resolved;
}

function sameEndpoint(left: string, right: string): boolean {
  try {
    return normalizeProviderEndpoint(left) === normalizeProviderEndpoint(right);
  } catch {
    return false;
  }
}

interface InteractionScope {
  readonly workspacePath: string;
  readonly runId: string;
  readonly sessionId: string;
}

interface PendingInteraction extends InteractionScope {
  readonly broker: DesktopInteractionBroker;
}

async function resolveDesktopModelRoute(
  workspacePath: string,
  credentialVault: CredentialVault,
  userConfigStore: UserConfigStore,
  effectiveConfigResolver: EffectiveConfigResolver,
  requestedModel?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const projectConfig = await loadPicoProjectConfig(workspacePath);
  const requested = resolveDesktopRequestedModel(projectConfig, requestedModel);
  try {
    const runtime = await loadEffectiveModelRuntime({
      workDir: workspacePath,
      projectTrusted: true,
      env,
      credentialVault,
      userConfigStore,
      configResolver: effectiveConfigResolver,
    });
    const active = runtime.router.providerConfig(requested ?? runtime.config.defaultModelRouteId);
    return {
      id: active.route.id,
      provider: active.provider,
      baseURL: active.config.baseURL,
      apiKey: active.config.apiKey,
      ...(active.config.auth ? { auth: active.config.auth } : {}),
      model: active.config.model,
      apiKeyEnv: active.route.apiKeyEnv,
      modelRouteId: active.route.id,
      capabilities: active.route.capabilities,
      modelRouter: runtime.router,
    };
  } catch (error) {
    if (error instanceof RuntimeProtocolError) throw error;
    throw new RuntimeProtocolError(
      RUNTIME_ERROR_CODES.FORBIDDEN,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function readDesktopPlanProjection(
  workspacePath: string,
  sessionId: string,
  picoHome: string,
  operationId: string,
): Promise<PlanProjection> {
  const lease = await globalSessionManager.getOrCreatePinned(sessionId, workspacePath, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  try {
    if (!lease.session.runtimeEventStore) {
      throw new Error("Plan projection requires durable Session storage");
    }
    return await new PlanCoordinator(lease.session.runtimeEventStore, {
      sessionId,
      invocationId: `plan-review:${operationId}`,
      runId: `plan-review:${operationId}`,
      turnId: `plan-review:${operationId}`,
    }).project();
  } finally {
    lease.release();
  }
}

async function claimDesktopPlanReview(
  workspacePath: string,
  sessionId: string,
  picoHome: string,
  input: {
    readonly operationId: string;
    readonly planId: string;
    readonly revision: number;
    readonly controlEpoch: string;
    readonly action: "execute" | "continue_editing" | "resume_execution" | "replan_execution";
    readonly feedback?: string;
  },
): Promise<PlanProjection> {
  const lease = await globalSessionManager.getOrCreatePinned(sessionId, workspacePath, {
    persistence: true,
    picoHome,
    runtimePort: createEngineRuntimePort(),
  });
  try {
    if (!lease.session.runtimeEventStore) {
      throw new Error("Plan review claim requires durable Session storage");
    }
    const coordinator = new PlanCoordinator(lease.session.runtimeEventStore, {
      sessionId,
      invocationId: `plan-review:${input.operationId}`,
      runId: `plan-review:${input.operationId}`,
      turnId: `plan-review:${input.operationId}`,
      writeGuard: lease.session,
    });
    const before = await coordinator.project();
    const claimed = await coordinator.claimReview({
      operationId: input.operationId,
      expectedSessionSequence: before.sessionSequence,
      planId: input.planId,
      revision: input.revision,
      controlEpoch: input.controlEpoch,
      action: input.action,
      ...(input.feedback ? { feedback: input.feedback } : {}),
    });
    await lease.session.refreshRuntimeProjection();
    return claimed;
  } finally {
    lease.release();
  }
}

function assertPendingPlanReview(
  projection: PlanProjection,
  input: {
    readonly planId: string;
    readonly expectedRevision: number;
    readonly expectedSessionSequence: number;
    readonly controlEpoch: string;
  },
): void {
  const pending = projection.pendingProposal;
  // The proposal identity is planId + revision. The session sequence also advances
  // for transcript/run events emitted after submit_plan, so equality here made the
  // first review click stale even though no Plan fact changed. PlanCoordinator still
  // applies the full watermark CAS and rejects any later plan.* mutation.
  if (
    projection.controlEpoch !== input.controlEpoch ||
    !pending ||
    pending.planId !== input.planId ||
    pending.revision !== input.expectedRevision
  ) {
    throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.CONFLICT, "计划已更新，请刷新审批卡后重试");
  }
}

function assertInterruptedPlanControl(
  projection: PlanProjection,
  input: {
    readonly planId: string;
    readonly expectedRevision: number;
    readonly expectedSessionSequence: number;
    readonly controlEpoch: string;
  },
  allowActiveGraph = false,
): void {
  const execution = projection.execution;
  if (
    !execution ||
    (execution.status !== "interrupted" &&
      !(allowActiveGraph && execution.status === "active" && execution.graph)) ||
    execution.planId !== input.planId ||
    execution.revision !== input.expectedRevision ||
    projection.controlEpoch !== input.controlEpoch
  ) {
    throw new RuntimeProtocolError(
      RUNTIME_ERROR_CODES.CONFLICT,
      "计划执行状态已更新，请刷新后重试",
    );
  }
}

function publishDesktopPlanHandoff(
  service: WorkspaceRuntimeService,
  workspacePath: string,
  handoff: PlanHandoff,
  nextResourceVersion: () => number,
): void {
  const proposal = handoff.projection.pendingProposal;
  if (!proposal) throw new Error("Plan handoff must carry a pending durable proposal");
  service.publishDesktopNotification(
    createRuntimeNotification({
      topic: "approval.requested",
      scope: { workspacePath, sessionId: handoff.sessionId, runId: handoff.runId },
      resourceVersion: nextResourceVersion(),
      at: Date.now(),
      payload: {
        approvalId: handoff.planId,
        runId: handoff.runId,
        request: jsonObject({
          title: proposal.title,
          detail: proposal.overview ?? "请审阅计划后选择下一步。",
          kind: "plan",
          risk: "high",
          planId: handoff.planId,
          expectedRevision: handoff.revision,
          expectedSessionSequence: handoff.expectedSessionSequence,
          controlEpoch: handoff.controlEpoch,
          operationId: handoff.operationId,
          plan: proposal,
        }),
      },
    }),
  );
  publishDesktopPlanProjection(
    service,
    workspacePath,
    handoff.projection,
    "proposed",
    nextResourceVersion,
  );
}

function publishDesktopPlanProjection(
  service: WorkspaceRuntimeService,
  workspacePath: string,
  projection: PlanProjection,
  operation: "proposed" | "updated" | "executing" | "continue_editing" | "rejected",
  nextResourceVersion: () => number,
): void {
  service.publishDesktopNotification(
    createRuntimeNotification({
      topic: "plan.updated",
      scope: { workspacePath, sessionId: projection.sessionId },
      resourceVersion: nextResourceVersion(),
      at: Date.now(),
      payload: {
        sessionId: projection.sessionId,
        projection: jsonObject(projection),
        operation,
      },
    }),
  );
}

function resolveDesktopRequestedModel(
  config: Awaited<ReturnType<typeof loadPicoProjectConfig>>,
  requestedModel?: string,
): string | undefined {
  const requested = requestedModel?.trim();
  // "inherit" = 不显式指定 → 回落调用方的 effective 默认路由（用户级）。
  if (!requested || requested === "inherit") return undefined;
  const aliased = config.compatibility.claude.enabled
    ? (config.compatibility.claude.modelAliases[requested] ?? requested)
    : requested;
  return aliased;
}

function persistReporterOverlayDelta(
  overlay: PersistentActiveOverlay,
  toolCallIds: Map<string, string>,
  event: DesktopReporterEvent,
  runtimeTurnId: string | undefined,
): boolean {
  const turn =
    typeof event.payload["turn"] === "number" && Number.isSafeInteger(event.payload["turn"])
      ? event.payload["turn"]
      : 0;
  // Desktop runId owns the live control lifecycle; Runtime turnId owns the
  // canonical message identity. They can belong to different runs.
  const stableTurnId = runtimeTurnId;
  if (event.type === "assistant.delta" || event.type === "assistant.reasoning.delta") {
    const text = firstString(event.payload["delta"]);
    if (!text || !event.sessionId) return true;
    if (!stableTurnId) throw new Error("Active Overlay 缺少对应 Runtime Turn 身份");
    const thinking = event.type === "assistant.reasoning.delta";
    void overlay.append({
      sessionId: event.sessionId,
      runId: event.runId,
      turnId: stableTurnId,
      itemId: `message:${stableTurnId}:${thinking ? "thinking" : "assistant"}`,
      streamId: `${thinking ? "thinking" : "assistant"}:live:${event.runId}:${turn}`,
      kind: thinking ? "thinking" : "text",
      text,
      anchorSequence: 0,
    });
    return true;
  }
  if (event.type === "tool.started") {
    const providerCallId = firstString(event.payload["providerCallId"]);
    const canonicalStart = event.payload["canonicalTranscriptStart"];
    const toolCallId =
      isJsonObject(canonicalStart) && typeof canonicalStart["toolCallId"] === "string"
        ? canonicalStart["toolCallId"]
        : undefined;
    if (providerCallId && toolCallId) toolCallIds.set(providerCallId, toolCallId);
    void overlay.complete(`thinking:live:${event.runId}:${turn}`);
    return false;
  }
  if (event.type === "tool.output") {
    const text = firstString(event.payload["chunk"]);
    const providerCallId = firstString(event.payload["providerCallId"]);
    const toolCallId = providerCallId ? toolCallIds.get(providerCallId) : undefined;
    if (!text || !event.sessionId || !toolCallId) return false;
    if (!stableTurnId) throw new Error("Active Overlay 缺少对应 Runtime Turn 身份");
    const stream = event.payload["stream"] === "stderr" ? "stderr" : "stdout";
    void overlay.append({
      sessionId: event.sessionId,
      runId: event.runId,
      turnId: stableTurnId,
      itemId: `tool:${toolCallId}`,
      streamId: `tool:live:${event.runId}:${toolCallId}:${stream}`,
      kind: "toolOutput",
      stream,
      text,
      anchorSequence: 0,
    });
    return true;
  }
  if (event.type === "assistant.message") {
    void overlay.complete(`assistant:live:${event.runId}:${turn}`);
    void overlay.complete(`thinking:live:${event.runId}:${turn}`);
    // The canonical message is already committed. The registry's legacy
    // non-streaming fallback would create another item with the Desktop ID.
    return true;
  } else if (event.type === "assistant.suppressed") {
    void overlay.complete(`assistant:live:${event.runId}:${turn}`);
    void overlay.complete(`thinking:live:${event.runId}:${turn}`);
  } else if (event.type === "tool.completed") {
    const result = event.payload["result"];
    const providerCallId =
      isJsonObject(result) && typeof result["toolCallId"] === "string"
        ? result["toolCallId"]
        : undefined;
    const toolCallId = providerCallId
      ? (toolCallIds.get(providerCallId) ?? providerCallId)
      : undefined;
    if (toolCallId) {
      void overlay.complete(`tool:live:${event.runId}:${toolCallId}:stdout`);
      void overlay.complete(`tool:live:${event.runId}:${toolCallId}:stderr`);
    }
  } else if (event.type === "run.finished" || event.type === "run.interrupted") {
    void overlay.flush();
  }
  return false;
}

export function publishDesktopReporterEvent(
  service: WorkspaceRuntimeService,
  workspacePath: string,
  event: DesktopReporterEvent,
  nextResourceVersion: () => number,
): void {
  if (event.type === "provider.retry") {
    service.publishDesktopNotification(
      createRuntimeNotification({
        topic: "run.providerRetry",
        scope: {
          workspacePath,
          runId: event.runId,
          ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        },
        resourceVersion: nextResourceVersion(),
        at: event.at,
        payload: event.payload as JsonObject,
      }),
    );
  }
  if (
    [
      "run.started",
      "run.finished",
      "run.interrupted",
      "assistant.delta",
      "assistant.reasoning.delta",
      "assistant.message",
      "assistant.suppressed",
      "tool.output",
    ].includes(event.type)
  ) {
    return;
  }
  service.publishDesktopNotification(
    createRuntimeNotification({
      topic: "run.timeline",
      scope: {
        workspacePath,
        runId: event.runId,
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
      },
      resourceVersion: nextResourceVersion(),
      at: event.at,
      payload: { runId: event.runId, item: timelineItem(event) },
    }),
  );
}

function timelineItem(event: DesktopReporterEvent): JsonObject {
  const kind = event.type.startsWith("tool.")
    ? "tool"
    : event.type.startsWith("subagent.")
      ? "agent"
      : "status";
  const safePayload = safeTimelinePayload(event.type, event.payload);
  const thinkingStatus = event.type === "assistant.thinking";
  const state = thinkingStatus
    ? safePayload["active"] === false
      ? "done"
      : "active"
    : event.type.endsWith("completed") ||
        event.type === "run.finished" ||
        (event.type === "provider.retry" && safePayload["phase"] === "started")
      ? "done"
      : "active";
  const detail = firstString(
    safePayload["content"],
    toolResultTimelineSummary(safePayload["result"]),
    safePayload["currentAction"],
    safePayload["summary"],
  );
  const explicitId = firstString(safePayload["timelineItemId"]);
  return jsonObject({
    ...(event.type === "provider.retry"
      ? { id: `status:provider-retry:${event.runId}:${String(safePayload["failedAttempt"])}` }
      : thinkingStatus
        ? { id: thinkingStatusId(event.runId, safePayload["turn"]) }
        : explicitId
          ? { id: explicitId }
          : {}),
    kind,
    title: timelineTitle(event.type, safePayload),
    ...(detail ? { detail } : {}),
    state,
    eventType: event.type,
    data: safePayload,
  });
}

function thinkingStatusId(runId: string, turn: unknown): string {
  const safeTurn = typeof turn === "number" && Number.isSafeInteger(turn) ? turn : 0;
  return `status:thinking:${runId}:${safeTurn}`;
}

function safeTimelinePayload(
  type: string,
  payload: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  if (type === "tool.completed") {
    const timelineItemId = firstString(payload["timelineItemId"]);
    return isJsonObject(payload["result"])
      ? { result: payload["result"], ...(timelineItemId ? { timelineItemId } : {}) }
      : {};
  }
  if (type === "subagent.trace" && payload["type"] === "tool.completed") {
    return {
      activityId: payload["activityId"],
      traceId: payload["traceId"],
      type: payload["type"],
      ...(isJsonObject(payload["result"]) ? { result: payload["result"] } : {}),
    };
  }
  return payload;
}

function timelineTitle(type: string, payload: Readonly<Record<string, unknown>>): string {
  if (type === "provider.retry")
    return payload["phase"] === "started" ? "正在重新连接模型" : "模型连接中断，准备重试";
  if (type === "assistant.thinking") return "Pico 正在推理";
  if (type === "tool.started") return `开始 ${firstString(payload["toolName"]) ?? "工具"}`;
  if (type === "tool.completed") {
    const result = isJsonObject(payload["result"]) ? payload["result"] : undefined;
    return `完成 ${firstString(result?.["toolName"]) ?? "工具"}`;
  }
  if (type === "subagent.activity") {
    return firstString(payload["task"], payload["agentName"]) ?? "子代理状态更新";
  }
  if (type === "turn.started") return `第 ${String(payload["turn"] ?? "?")} 轮开始`;
  if (type === "run.finished") return "任务执行完成";
  if (type === "run.interrupted") return "任务已中断";
  return type;
}

function toolResultTimelineSummary(value: unknown): string | undefined {
  if (!isJsonObject(value)) return undefined;
  const size = value["rawSizeBytes"];
  const status = value["status"];
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return undefined;
  return `${status === "succeeded" ? "Tool completed" : "Tool failed"} · ${size} bytes`;
}

function publishInteractionEvent(
  service: WorkspaceRuntimeService,
  interaction: PendingInteraction,
  event: DesktopInteractionEvent,
  pendingApprovals: Map<string, PendingInteraction>,
  pendingPrompts: Map<string, PendingInteraction>,
  resolvedApprovals: Map<string, InteractionScope>,
  resolvedPrompts: Map<string, InteractionScope>,
  nextResourceVersion: () => number,
): void {
  const scope = {
    workspacePath: interaction.workspacePath,
    sessionId: interaction.sessionId,
    runId: interaction.runId,
  };
  if (event.kind === "approval.pending") {
    pendingApprovals.set(
      interactionKey(interaction.workspacePath, event.notice.taskId),
      interaction,
    );
    service.publishDesktopNotification(
      createRuntimeNotification({
        topic: "approval.requested",
        scope,
        resourceVersion: nextResourceVersion(),
        at: event.at,
        // providerCallId/diff/sessionScope 透传见 approval-wire.ts（3-D 漏账补齐）。
        payload: buildApprovalRequestedPayload(event.notice, interaction.runId),
      }),
    );
    return;
  }
  if (event.kind === "approval.settled") {
    const key = interactionKey(interaction.workspacePath, event.taskId);
    pendingApprovals.delete(key);
    rememberResolved(resolvedApprovals, key, interaction);
    service.publishDesktopNotification(
      createRuntimeNotification({
        topic: "approval.resolved",
        scope,
        resourceVersion: nextResourceVersion(),
        at: event.at,
        payload: {
          approvalId: event.taskId,
          decision:
            event.decision === "approve-session"
              ? "allow_session"
              : event.decision === "approve"
                ? "allow_once"
                : "deny",
        },
      }),
    );
    return;
  }
  if (event.kind === "prompt.pending") {
    pendingPrompts.set(
      interactionKey(interaction.workspacePath, event.request.requestId),
      interaction,
    );
    service.publishDesktopNotification(
      createRuntimeNotification({
        topic: "prompt.requested",
        scope,
        resourceVersion: nextResourceVersion(),
        at: event.at,
        payload: {
          promptId: event.request.requestId,
          runId: interaction.runId,
          prompt: jsonObject({
            question: event.request.question,
            ...(event.request.header ? { header: event.request.header } : {}),
            options: event.request.options.map((option) => ({
              optionId: option.optionId,
              label: option.label,
              ...(option.description ? { description: option.description } : {}),
            })),
            ...(event.request.freeText === true ? { freeText: true } : {}),
          }),
        },
      }),
    );
    return;
  }
  const key = interactionKey(interaction.workspacePath, event.requestId);
  pendingPrompts.delete(key);
  rememberResolved(resolvedPrompts, key, interaction);
  service.publishDesktopNotification(
    createRuntimeNotification({
      topic: "prompt.resolved",
      scope,
      resourceVersion: nextResourceVersion(),
      at: event.at,
      payload: { promptId: event.requestId },
    }),
  );
}

function unknownInteraction(kind: "Approval" | "Prompt", id: string): RuntimeProtocolError {
  return new RuntimeProtocolError(RUNTIME_ERROR_CODES.NOT_FOUND, `${kind} ${id} 不存在或已过期`);
}

function assertInteractionScope(
  expected: InteractionScope,
  requested: { readonly runId?: string; readonly sessionId?: string },
  kind: "Approval" | "Prompt",
  id: string,
  workspacePath: string,
): void {
  if (
    expected.workspacePath !== workspacePath ||
    (requested.runId !== undefined && requested.runId !== expected.runId) ||
    (requested.sessionId !== undefined && requested.sessionId !== expected.sessionId)
  ) {
    throw unknownInteraction(kind, id);
  }
}

function interactionKey(workspacePath: string, id: string): string {
  return `${workspacePath}\0${id}`;
}

function removeBrokerInteractions(
  interactions: Map<string, PendingInteraction>,
  broker: DesktopInteractionBroker,
): void {
  for (const [id, interaction] of interactions) {
    if (interaction.broker === broker) interactions.delete(id);
  }
}

function rememberResolved(
  interactions: Map<string, InteractionScope>,
  key: string,
  scope: InteractionScope,
): void {
  interactions.set(key, scope);
  if (interactions.size > 2_000) interactions.delete(interactions.keys().next().value as string);
}

function jsonObject(value: unknown): JsonObject {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error("Desktop event is not JSON serializable");
  const parsed: unknown = JSON.parse(serialized);
  if (!isJsonObject(parsed) || !isJsonValue(parsed)) {
    throw new Error("Desktop event must be a JSON object");
  }
  return parsed as JsonObject;
}

function firstString(...values: readonly unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.length > 0);
}

/** A pending plan inherits the authorization of its actual proposing Run, never the model text. */
async function readPlanSwarmAuthorization(
  session: Session,
  planId: string,
): Promise<AgentSwarmAuthorizationSource | undefined> {
  const store = session.runtimeEventStore;
  if (!store) return undefined;
  const { entries } = await store.readSessionEntriesOfKinds(session.id, [
    "plan.proposed",
    "plan.revised",
  ]);
  const proposal = entries
    .map(({ event }) => event)
    .findLast(
      (event) =>
        (event.kind === "plan.proposed" || event.kind === "plan.revised") &&
        event.data.proposal.planId === planId,
    );
  if (!proposal) return undefined;
  const events = await store.readRun(session.id, proposal.runId);
  const started = events.find((event) => event.kind === "run.started");
  if (!started) {
    throw new Error(
      `Plan ${planId} proposing Run ${proposal.runId} is missing its run.started authorization`,
    );
  }
  return started.data.agentSwarmAuthorization;
}
