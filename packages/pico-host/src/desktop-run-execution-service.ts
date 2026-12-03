import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { ImagePart } from "@pico/core";
import { canonicalResourceName } from "@pico/core";
import {
  createRuntimeRequest,
  RUNTIME_ERROR_CODES,
  RuntimeProtocolError,
  type JsonObject,
  type JsonValue,
  type RuntimeSkillReference,
  type RuntimeUserInput,
} from "@pico/protocol";
import type { SqliteSessionWorkbarRepository } from "@pico/storage";
import { findAgentProfile, loadAgentCatalog } from "./agent-catalog.js";
import { loadPicoProjectConfig } from "./config/pico-config.js";
import type { ConfiguredSubagentCatalog } from "./configured-subagent-catalog.js";
import {
  ensureDesktopSkillTranscriptEntry,
  isTerminalRunStatus,
  runtimeInputDisplay,
} from "./desktop-run-input.js";
import type { PluginRuntimeSnapshotRegistry } from "./plugins/plugin-runtime-snapshot-registry.js";
import { renderAgentDispatchPrompt } from "./prompt/agent-activation.js";
import { renderSkillActivation } from "./prompt/skill-activation.js";
import { isJsonRecord, requireJsonRecord } from "./index.js";
import { logger } from "./logger.js";
import { RuntimeRun } from "./product-runtime-run.js";
import type { Session } from "./session.js";
import { resolveSessionInputAttachments } from "./session-input-attachments.js";
import { SkillLoader } from "./skill-catalog.js";
import type { HookTrustAuthority } from "./hooks/trust/store.js";
import type { DaemonRunExecution, WorkspaceRuntimeService } from "./workspace-runtime-service.js";

export interface ResolvedRuntimeUserInput {
  readonly input?: RuntimeUserInput;
  readonly prompt: string;
  readonly displayText?: string;
  readonly execution?: DaemonRunExecution;
  /** text 输入的图片附件（3-D 漏账补齐）：daemon 走 resumeExistingSession，
   * 用户消息由本层 commit——附件必须挂在本层而非 engine executor。 */
  readonly images?: ImagePart[];
}

export interface DesktopRunExecutionContext {
  readonly runtimeService: Pick<WorkspaceRuntimeService, "handle" | "startForegroundRun">;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly picoHome: string;
  readonly pluginRuntimeSnapshotRegistry: PluginRuntimeSnapshotRegistry;
  readonly configuredSubagentCatalog: ConfiguredSubagentCatalog;
  readonly requireSession: (workspacePath: string, sessionId: string) => Promise<JsonValue>;
  readonly requireTrustedWorkspace: (workspacePath: string) => Promise<string>;
  readonly createSession: (
    workspacePath: string,
    title: string,
    sessionId: string,
    modelRouteId?: string,
  ) => Promise<JsonValue>;
  readonly workbarRepository: (workspacePath: string) => SqliteSessionWorkbarRepository;
  readonly withSession: <T>(
    workspacePath: string,
    sessionId: string,
    operation: (session: Session) => Promise<T>,
  ) => Promise<T>;
  readonly getSessionSettings: (workspacePath: string, session: Session) => Promise<unknown>;
  readonly publishTranscriptUpdate: (
    workspacePath: string,
    sessionId: string,
    mode: "reload" | "truncate",
  ) => void;
}

/**
 * Run 执行链：用户输入归一化、Session 准备、活动 Run 查询与前台 Run 启动/提交。
 * 请求准入与幂等由 DesktopRunRequestService 负责；本模块不持有请求状态。
 */
export class DesktopRunExecutionService {
  constructor(private readonly context: DesktopRunExecutionContext) {}

  async ensureSessionForMessage(
    workspacePath: string,
    message: string,
    sessionId: string,
    modelRouteId?: string,
  ): Promise<JsonValue> {
    try {
      return await this.context.requireSession(workspacePath, sessionId);
    } catch (error) {
      if (
        !(error instanceof RuntimeProtocolError) ||
        error.code !== RUNTIME_ERROR_CODES.NOT_FOUND
      ) {
        throw error;
      }
    }
    const title = message.replace(/\s+/gu, " ").trim().slice(0, 80);
    const created = requireJsonRecord(
      await this.context.createSession(workspacePath, title, sessionId, modelRouteId),
      "session.create result",
    );
    return requireJsonRecord(created["session"], "session.create session");
  }

  async findActiveSessionRun(
    workspacePath: string,
    sessionId: string,
  ): Promise<JsonObject | undefined> {
    const value = requireJsonRecord(
      await this.context.runtimeService.handle(
        createRuntimeRequest("runs.list", { workspacePath, sessionId }),
      ),
      "runs.list result",
    );
    const runs = Array.isArray(value["runs"]) ? value["runs"] : [];
    return runs
      .filter(isJsonRecord)
      .find((run) => !isTerminalRunStatus(String(run["status"] ?? "")));
  }

  async findActiveWorkspaceRun(workspacePath: string): Promise<JsonObject | undefined> {
    const value = requireJsonRecord(
      await this.context.runtimeService.handle(
        createRuntimeRequest("runs.list", { workspacePath }),
      ),
      "runs.list result",
    );
    const runs = Array.isArray(value["runs"]) ? value["runs"] : [];
    return runs
      .filter(isJsonRecord)
      .find((run) => !isTerminalRunStatus(String(run["status"] ?? "")));
  }

  async startSessionRun(
    workspacePath: string,
    sessionId: string,
    input: RuntimeUserInput,
    resolvedInput: ResolvedRuntimeUserInput | undefined,
    identity: {
      readonly inputKey: string;
      readonly runStartKey: string;
    },
  ): Promise<JsonObject> {
    try {
      const resolved =
        resolvedInput ?? (await this.resolveRuntimeUserInput(workspacePath, input, sessionId));
      // A conversation-first client is allowed to send its first message without opening the
      // settings screen. Materialize the effective user/project defaults before run.start so the
      // production host observes the same durable Session settings as an explicit settings.get.
      await this.context.withSession(workspacePath, sessionId, async (session) => {
        await this.context.getSessionSettings(workspacePath, session);
        await session.flushPersistence();
      });
      const canonicalInput = resolved.input ?? input;
      const checkpointId = await this.commitSessionInputOnce(
        workspacePath,
        sessionId,
        resolved.prompt,
        resolved.displayText ?? runtimeInputDisplay(canonicalInput),
        canonicalInput,
        identity.inputKey,
        resolved.images,
      );
      return requireJsonRecord(
        await this.context.runtimeService.startForegroundRun({
          workspacePath,
          sessionId,
          prompt: resolved.prompt,
          execution: { ...(resolved.execution ?? {}), resumeExistingSession: true, checkpointId },
          idempotencyKey: identity.runStartKey,
        }),
        "run.start result",
      );
    } catch (error) {
      if (error instanceof RuntimeProtocolError) throw error;
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.CONFLICT,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async commitSessionInputOnce(
    workspacePath: string,
    sessionId: string,
    prompt: string,
    displayText: string,
    input: RuntimeUserInput,
    idempotencyKey: string,
    images?: ImagePart[],
  ): Promise<string> {
    const digest = createHash("sha256")
      .update(`${workspacePath}\0${sessionId}\0${idempotencyKey}`)
      .digest("hex");
    const messageId = `desktop-input:${digest}`;
    await this.context.withSession(workspacePath, sessionId, async (session) => {
      // Close abandoned tool batches before a new user message can separate a
      // call from its recovery result. Keep recovery and input in the same lane.
      const capability = session.runtimeEventCapability;
      if (!capability) throw new Error("Desktop input requires a durable RuntimeEvent store");
      await RuntimeRun.reconcileIncompleteRuns({ capability });
      await RuntimeRun.repairSessionProjection(session, { capability });
      const hasMessage = session
        .getHistory()
        .some(
          (message) =>
            message.role === "user" && message.providerData?.["picoDesktopInputId"] === messageId,
        );
      if (!hasMessage) {
        if (!session.fileHistory.snapshots.some((snapshot) => snapshot.messageId === messageId)) {
          await session.beginRewindPoint({ userPrompt: displayText, messageId });
        }
        const receipt = await session.commitMessageOnce(`user-message:${messageId}`, {
          role: "user",
          content: prompt,
          providerData: {
            picoKind: "desktop_user_input",
            picoDesktopInputId: messageId,
            displayText,
            ...(input.kind === "text" && input.skills ? { skills: input.skills } : {}),
            ...(input.kind === "text" && input.orchestrationMode
              ? { picoDesktopOrchestrationMode: input.orchestrationMode }
              : {}),
          },
          ...(images && images.length > 0 ? { images } : {}),
        });
        await session.bindRewindPointSource(messageId, receipt);
      }
      if (input.kind === "skill") {
        await ensureDesktopSkillTranscriptEntry(session, input, messageId);
      }
      await session.flushPersistence();
    });
    this.context.publishTranscriptUpdate(workspacePath, sessionId, "reload");
    return messageId;
  }

  async resolveRuntimeUserInput(
    workspacePath: string,
    input: RuntimeUserInput,
    sessionId?: string,
  ): Promise<ResolvedRuntimeUserInput> {
    const attachments =
      input.kind === "text" && input.attachments?.length
        ? await resolveSessionInputAttachments({
            attachments: input.attachments,
            ...(sessionId ? { sessionId } : {}),
            repository: this.context.workbarRepository(
              await this.context.requireTrustedWorkspace(workspacePath),
            ),
          }).catch((cause: unknown) => {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.ATTACHMENT_REJECTED,
              cause instanceof Error ? cause.message : "附件解析失败，请更换文件后重试。",
            );
          })
        : undefined;
    const attachmentFields = attachments
      ? {
          displayText: [runtimeInputDisplay(input) || "请查看附件", attachments.displaySuffix]
            .filter(Boolean)
            .join("\n\n"),
          ...(attachments.images.length ? { images: attachments.images } : {}),
        }
      : {};
    const withAttachments = (prompt: string) =>
      [prompt || (attachments ? "请查看附件" : ""), attachments?.promptSuffix]
        .filter(Boolean)
        .join("\n\n");
    if (input.kind === "text" && !input.skills) {
      return {
        prompt: withAttachments(input.text),
        ...attachmentFields,
        ...(input.orchestrationMode
          ? { execution: { orchestrationMode: input.orchestrationMode } }
          : {}),
      };
    }
    const canonical = await this.context.requireTrustedWorkspace(workspacePath);
    const pluginSnapshot = await this.context.pluginRuntimeSnapshotRegistry.get(canonical);
    const config = await loadPicoProjectConfig(canonical);
    const compatibility = config.compatibility.claude;
    if (input.kind === "agent") {
      if (input.subagentId !== undefined) {
        const preset = await this.context.configuredSubagentCatalog.resolve(input.subagentId);
        return {
          prompt: [
            "请用指定子 Agent 执行下面任务。必须调用 agent_spawn。",
            JSON.stringify({ subagent_id: preset.id, task: input.task }, null, 2),
          ].join("\n"),
          execution: { allowedTools: ["agent_spawn", "agent_output"] },
        };
      }
      const profiles = await loadAgentCatalog<HookTrustAuthority>({
        logger,
        workDir: canonical,
        includeBuiltins: true,
        includeClaudeProjectResources: compatibility.enabled && compatibility.projectResources,
        includeClaudeUserResources: compatibility.enabled && compatibility.userResources,
        ...(pluginSnapshot.agentSources ? { externalSources: pluginSnapshot.agentSources } : {}),
        env: this.context.env,
        picoHome: this.context.picoHome,
      });
      const profile = findAgentProfile(profiles, input.name);
      if (!profile) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.NOT_FOUND,
          `未找到 Agent: ${input.name}。可用 Agents: ${profiles.map((item) => item.name).join(", ") || "none"}`,
        );
      }
      return {
        prompt: renderAgentDispatchPrompt(profile, input.task),
        execution: {
          orchestrationMode: "swarm",
          allowedTools: ["update_agent_graph", "yield_agent_graph", "agent_output"],
        },
      };
    }
    const references: readonly RuntimeSkillReference[] =
      input.kind === "text" ? input.skills! : [{ name: input.name }];
    const loader = new SkillLoader<HookTrustAuthority>(canonical, {
      logger,
      includeUserResources: true,
      includeClaudeProjectResources: compatibility.enabled && compatibility.projectResources,
      includeClaudeUserResources: compatibility.enabled && compatibility.userResources,
      ...(pluginSnapshot.skillSources ? { externalSources: pluginSnapshot.skillSources } : {}),
      env: this.context.env,
      picoHome: this.context.picoHome,
    });
    // Resolve the entire effective catalog before producing any durable input or Run.
    const catalog = await loader.list();
    const skills: typeof catalog = [];
    const canonicalReferences: RuntimeSkillReference[] = [];
    const seen = new Set<string>();
    for (const reference of references) {
      const skill = catalog.find(
        (candidate) =>
          canonicalResourceName(candidate.name) === canonicalResourceName(reference.name),
      );
      if (!skill)
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.NOT_FOUND,
          `未找到 Skill: ${reference.name}`,
        );
      if (
        (reference.sourceId !== undefined && reference.sourceId !== skill.source?.id) ||
        (reference.sourcePath !== undefined &&
          resolve(reference.sourcePath).normalize("NFC") !== skill.sourcePath?.normalize("NFC"))
      ) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.CONFLICT,
          `Skill ${reference.name} 来源已变化，请重新选择`,
        );
      }
      const identity = `${canonicalResourceName(skill.name)}\0${skill.source?.id ?? ""}\0${skill.sourcePath ?? ""}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      skills.push(skill);
      canonicalReferences.push({
        name: skill.name,
        ...(skill.source?.id ? { sourceId: skill.source.id } : {}),
        ...(skill.sourcePath ? { sourcePath: skill.sourcePath } : {}),
      });
    }
    const models = [...new Set(skills.flatMap((skill) => (skill.model ? [skill.model] : [])))];
    if (models.length > 1)
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.CONFLICT,
        `技能声明的模型冲突: ${models.join(", ")}`,
      );
    const toolDeclarations = skills.flatMap((skill) =>
      skill.allowedTools ? [skill.allowedTools] : [],
    );
    const allowedTools =
      toolDeclarations.length === 0
        ? undefined
        : toolDeclarations[0]!.filter((tool) =>
            toolDeclarations.every((tools) => tools.includes(tool)),
          );
    const activations = skills
      .filter((skill) => skill.sourcePath && skill.hooks !== undefined)
      .map((skill) => ({
        name: skill.name,
        sourcePath: skill.sourcePath!,
        hooks: skill.hooks,
        ...(skill.source?.id ? { sourceId: skill.source.id } : {}),
      }));
    const execution: DaemonRunExecution = {
      ...(input.kind === "text" && input.orchestrationMode
        ? { orchestrationMode: input.orchestrationMode }
        : {}),
      ...(models[0] ? { requestedModel: models[0] } : {}),
      ...(allowedTools ? { allowedTools } : {}),
      ...(input.kind === "text" && activations.length ? { skillActivations: activations } : {}),
      ...(input.kind === "skill" && activations[0] ? { skillActivation: activations[0] } : {}),
    };
    const prompts = skills.map(
      (skill) =>
        renderSkillActivation({
          name: skill.name,
          args: input.kind === "skill" ? (input.args ?? "") : input.text,
          body: skill.body,
          ...(skill.sourcePath ? { sourcePath: skill.sourcePath } : {}),
          trigger: "user-slash",
        }).prompt,
    );
    if (input.kind === "text") prompts.push(`用户任务：\n${input.text}`);
    return {
      prompt: withAttachments(prompts.join("\n\n")),
      ...(input.kind === "text" ? { input: { ...input, skills: canonicalReferences } } : {}),
      ...attachmentFields,
      ...(Object.keys(execution).length > 0 ? { execution } : {}),
    };
  }
}
