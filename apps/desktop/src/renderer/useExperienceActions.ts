import { useMemo } from "react";
import type { MutableRefObject } from "react";
import type { ExperienceReview, TaskExperienceCandidate } from "@pico/core";
import type { RuntimeMemoryItem, RuntimeParams, RuntimeResult } from "@pico/protocol";
import type { DesktopBridge } from "../preload/contract.js";
import {
  EXPERIENCE_FEEDBACK_CAPABILITY,
  MEMORY_LEARNING_V3_CAPABILITY,
  TASK_EXPERIENCE_CAPABILITY,
} from "./runtime-capabilities.js";
import type { RuntimePorts } from "./runtime-ports.js";
import { invoke, RuntimeInvocationError } from "./runtime-request.js";
import type { ExperienceFeedbackRequest, ExperienceReviewRequest } from "./useTaskExperience.js";

export interface ExperienceActions {
  queryTaskExperiences(
    workspacePath: string,
    options?: {
      sessionId?: string | undefined;
      review?: ExperienceReview | undefined;
      representation?: "case" | "method";
    },
  ): Promise<RuntimeResult<"memory.learning.query">>;
  detailTaskExperience(
    workspacePath: string,
    candidateId: string,
  ): Promise<RuntimeResult<"memory.learning.detail">>;
  reviewTaskExperience(
    workspacePath: string,
    input: ExperienceReviewRequest,
  ): Promise<TaskExperienceCandidate>;
  feedbackTaskExperience(
    workspacePath: string,
    input: ExperienceFeedbackRequest,
  ): Promise<TaskExperienceCandidate>;
  queryExperienceUses(
    workspacePath: string,
    options?: Omit<RuntimeParams<"memory.experience.query">, "workspacePath">,
  ): Promise<RuntimeResult<"memory.experience.query">>;
  detailExperienceUse(
    workspacePath: string,
    useId: string,
  ): Promise<RuntimeResult<"memory.experience.detail">>;
  getExperienceMemoryItem(
    workspacePath: string,
    itemId: string,
  ): Promise<RuntimeMemoryItem | undefined>;
  feedbackExperienceUse(
    workspacePath: string,
    input: Omit<RuntimeParams<"memory.experience.feedback">, "workspacePath">,
  ): Promise<RuntimeResult<"memory.experience.feedback">>;
}

export interface ExperienceDomainPorts extends RuntimePorts {
  readonly getBridge: () => DesktopBridge | undefined;
  readonly runtimeCapabilitiesRef: MutableRefObject<Set<string>>;
  readonly loadMemory: (bridge: DesktopBridge, workspacePath: string) => Promise<void>;
  readonly bumpExecutionLearningRevision: () => void;
}

/**
 * Task-experience review/feedback and experience-use history. Writes bump the
 * learning revision and refresh the memory projection; background collection
 * stays in the host.
 */
export function useExperienceActions(ports: ExperienceDomainPorts): ExperienceActions {
  const {
    preview,
    dataRef,
    getBridge,
    runtimeCapabilitiesRef,
    loadMemory,
    bumpExecutionLearningRevision,
  } = ports;

  return useMemo<ExperienceActions>(
    () => ({
      async queryTaskExperiences(workspacePath, options = {}) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !(
            runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
            runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
          ) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持任务经验管理。");
        return invoke(bridge, "memory.learning.query", {
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 as const }
            : {}),
          workspacePath,
          ...(options.sessionId ? { sessionId: options.sessionId } : {}),
          ...(options.review ? { review: options.review } : {}),
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY) &&
          options.representation
            ? { representation: options.representation }
            : {}),
        });
      },
      async detailTaskExperience(workspacePath, candidateId) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !(
            runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
            runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
          ) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持任务经验管理。");
        return invoke(bridge, "memory.learning.detail", {
          workspacePath,
          candidateId,
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 as const }
            : {}),
        });
      },
      async reviewTaskExperience(workspacePath, input) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !(
            runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
            runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
          ) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持任务经验管理。");
        if (
          !runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY) &&
          (input.action === "revise" || input.action === "keep_case")
        )
          throw new Error("当前 Host 不支持此操作，请更新后重试。");
        const result = await invoke(bridge, "memory.learning.review", {
          workspacePath,
          ...input,
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 as const }
            : {}),
        });
        if (dataRef.current.workspacePath === workspacePath) {
          bumpExecutionLearningRevision();
          void loadMemory(bridge, workspacePath).catch(() => undefined);
        }
        return result.candidate;
      },
      async feedbackTaskExperience(workspacePath, input) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !(
            runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
            runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
          ) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持任务经验管理。");
        const result = await invoke(bridge, "memory.learning.feedback", {
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 as const }
            : {}),
          workspacePath,
          ...input,
        });
        if (dataRef.current.workspacePath === workspacePath) bumpExecutionLearningRevision();
        return result.candidate;
      },
      async queryExperienceUses(workspacePath, options = {}) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !runtimeCapabilitiesRef.current.has(EXPERIENCE_FEEDBACK_CAPABILITY) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持经验使用记录。");
        return invoke(bridge, "memory.experience.query", {
          workspacePath,
          ...options,
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 }
            : {}),
        });
      },
      async detailExperienceUse(workspacePath, useId) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !runtimeCapabilitiesRef.current.has(EXPERIENCE_FEEDBACK_CAPABILITY) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持经验使用记录。");
        return invoke(bridge, "memory.experience.detail", {
          workspacePath,
          useId,
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 }
            : {}),
        });
      },
      async feedbackExperienceUse(workspacePath, input) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          !runtimeCapabilitiesRef.current.has(EXPERIENCE_FEEDBACK_CAPABILITY) ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前 Runtime 不支持经验使用记录。");
        if (
          !runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY) &&
          (input.action === "helpful" || input.action === "correct")
        )
          throw new Error("当前 Host 不支持此操作，请更新后重试。");
        const result = await invoke(bridge, "memory.experience.feedback", {
          ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            ? { learningVersion: 3 }
            : {}),
          workspacePath,
          ...input,
        });
        if (dataRef.current.workspacePath === workspacePath) {
          bumpExecutionLearningRevision();
          void loadMemory(bridge, workspacePath).catch(() => undefined);
        }
        return result;
      },
      async getExperienceMemoryItem(workspacePath, itemId) {
        const bridge = getBridge();
        if (
          preview ||
          !bridge ||
          dataRef.current.workspacePath !== workspacePath ||
          !dataRef.current.trusted
        )
          throw new Error("当前工作区无法读取经验管理状态。");
        try {
          return (
            await invoke(bridge, "memory.get", {
              workspacePath,
              itemId,
              ...(runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
              runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
                ? {
                    learningVersion: (runtimeCapabilitiesRef.current.has(
                      MEMORY_LEARNING_V3_CAPABILITY,
                    )
                      ? 3
                      : 2) as 2 | 3,
                  }
                : {}),
            })
          ).item;
        } catch (failure) {
          if (failure instanceof RuntimeInvocationError && failure.code === "NOT_FOUND")
            return undefined;
          throw failure;
        }
      },
    }),
    [
      bumpExecutionLearningRevision,
      dataRef,
      getBridge,
      loadMemory,
      preview,
      runtimeCapabilitiesRef,
    ],
  );
}
