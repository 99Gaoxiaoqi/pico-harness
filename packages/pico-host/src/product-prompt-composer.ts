import {
  ISOLATED_HEADLESS_COMPLETION_CONTRACT,
  PromptComposer as HostPromptComposer,
  type PromptLayers,
} from "./prompt-composer.js";
import type { GoalManager } from "@pico/runtime/goal-manager";
import { hostShellDialect } from "@pico/runtime/host-shell";
import { logger } from "@pico/pico-host/logger";
import { WorkspaceTodoStore as TodoStore } from "./workspace-todo-store.js";
import { SkillLoader } from "./skill-catalog.js";
import type { HookTrustAuthority } from "@pico/pico-host/hooks/trust/store";

export { ISOLATED_HEADLESS_COMPLETION_CONTRACT };
export type { PromptLayers };
export type {
  PromptComposerLogger,
  PromptGoalManager,
  PromptSkillLoader,
  PromptTodoStore,
} from "./prompt-composer.js";

/** Engine compatibility inputs for Pico Host's prompt assembly policy. */
export interface PromptComposerOptions {
  goalManager?: GoalManager;
  todoStore?: TodoStore;
  skillLoader?: SkillLoader<HookTrustAuthority>;
  onInstructionsLoaded?: (paths: readonly string[]) => void | Promise<void>;
  isolatedHeadless?: boolean;
  researchMode?: boolean;
  managedWorkspaceRead?: boolean;
  picoHome?: string;
  graphToolsAvailable?: boolean;
  swarmMode?: boolean;
}

/**
 * Compatibility adapter for host-owned prompt composition.
 *
 * Legacy callers retain the source Todo/Skill adapters and product logging; the
 * reusable implementation only receives narrow ports for each dynamic layer.
 */
export class PromptComposer extends HostPromptComposer {
  constructor(workDir: string, planMode = false, options?: PromptComposerOptions) {
    const inputs = options ?? {};
    super(workDir, planMode, {
      ...inputs,
      skillLoader: inputs.skillLoader ?? new SkillLoader<HookTrustAuthority>(workDir, { logger }),
      todoStore: inputs.todoStore ?? new TodoStore(workDir, {}, logger),
      logger,
      hostShellDialect,
    });
  }
}
