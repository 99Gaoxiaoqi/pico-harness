import type { RefObject } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle, Sparkles } from "lucide-react";
import type { RuntimeStore } from "../runtime.js";
import { Button } from "../ui/primitives.js";
import { InlineNotice } from "../components.js";
import { copyText } from "../clipboard.js";
import {
  modelCommunicationDiagnostic,
  providerRetryKey,
  providerStatusDiagnostic,
} from "../provider-retry.js";
import { ConversationTranscript } from "./ConversationTranscript.js";
import { ExperienceDrawerTrigger } from "../ExperienceDrawer.js";
import {
  TaskExperiencePanel,
  isExperienceSuggestion,
  experienceNeedsReview,
} from "../TaskExperiencePanel.js";
import { ExperienceUsagePanel } from "../ExperienceUsagePanel.js";
import { ProviderFailureCard, ProviderRetryBanner } from "./ProviderRequestStatus.js";
import { newTaskGreeting } from "./timeline-view.js";
import type { ConversationItemView } from "./conversation-types.js";
import type { ConversationComposerHandle } from "./ConversationComposer.js";
import type { ConversationPageModel } from "./useConversationPageModel.js";
import type { TaskExperienceState } from "../useTaskExperience.js";
import type { ExperienceLedgerState } from "../useExperienceLedger.js";

export interface ConversationPageTranscriptProps {
  readonly runtime: RuntimeStore;
  readonly page: ConversationPageModel;
  readonly experience: TaskExperienceState;
  readonly ledger: ExperienceLedgerState;
  readonly draft: string;
  readonly handleDraftChange: (value: string) => void;
  readonly composerInputRef: RefObject<ConversationComposerHandle | null>;
  readonly beginEditingUserMessage: (
    item: Extract<ConversationItemView, { readonly kind: "userMessage" }>,
  ) => void;
  readonly quoteIntoMainComposer: (text: string) => void;
  readonly quoteIntoSideChat: (text: string) => void;
  readonly onOpenItem: (item: ConversationItemView) => void;
  readonly openWorkbarTab: (kind: "inspector") => void;
}

export function ConversationPageTranscript({
  runtime,
  page,
  experience,
  ledger,
  draft,
  handleDraftChange,
  composerInputRef,
  beginEditingUserMessage,
  quoteIntoMainComposer,
  quoteIntoSideChat,
  onOpenItem,
  openWorkbarTab,
}: ConversationPageTranscriptProps) {
  const navigate = useNavigate();
  const { data, actions, busy } = runtime;
  const {
    sessionRef,
    sessionId,
    workspacePath,
    conversation,
    activeRun,
    retryNotice,
    parentRef,
    childParent,
    session,
    items,
    legacyStorageBlocked,
    legacyStoragePath,
  } = page;

  const retryItem = retryNotice
    ? {
        id: `provider-retry:${retryNotice.runId}`,
        kind: "status" as const,
        title: "模型请求重试中",
        at: retryNotice.at,
      }
    : undefined;

  return conversation?.loadError ? (
    <div className="conversation-empty-state" role="alert">
      <AlertTriangle aria-hidden="true" />
      <h3>无法恢复这个会话</h3>
      <p>{conversation.loadError}</p>
      <Button
        disabled={Boolean(busy)}
        onClick={() => sessionRef && actions.loadSession(sessionRef)}
      >
        重新载入
      </Button>
    </div>
  ) : (
    <>
      {sessionRef && conversation?.hasEarlier && (
        <div className="conversation-history-pagination">
          <Button
            variant="quiet"
            disabled={Boolean(busy)}
            onClick={() => void actions.loadEarlierSession(sessionRef)}
          >
            {busy === "load-earlier-session" ? "正在加载…" : "加载更早记录"}
          </Button>
        </div>
      )}
      <ConversationTranscript
        mediaScope={
          sessionRef
            ? { workspacePath: sessionRef.workspacePath, sessionId: sessionRef.sessionId }
            : undefined
        }
        activeRun={activeRun}
        items={retryItem ? [...items, retryItem] : items}
        renderRunFooter={
          experience.supported || ledger.supported
            ? (runId) =>
                experience.items.some((item) => item.runId === runId) ||
                ledger.uses.some((use) => (use.hostRunId ?? use.runId) === runId) ||
                (!ledger.supported &&
                  experience.reuse.some((reference) => reference.runId === runId)) ? (
                  <>
                    {experience.supported &&
                      (experience.items.some(
                        (item) =>
                          item.runId === runId &&
                          isExperienceSuggestion(item) &&
                          experienceNeedsReview(item),
                      ) ? (
                        <ExperienceDrawerTrigger
                          key={JSON.stringify([workspacePath, sessionId, runId])}
                          title={
                            experience.learningVersion === 3 ? "本轮需你决定" : "审核本轮任务经验"
                          }
                        >
                          <TaskExperiencePanel
                            learningVersion={experience.learningVersion}
                            sessionId={sessionId}
                            workspacePath={workspacePath}
                            items={experience.items.filter((item) => item.runId === runId)}
                            reuse={[]}
                            onDetail={experience.onDetail}
                            onReview={experience.onReview}
                            onFeedback={experience.onFeedback}
                          />
                          {!ledger.supported && (
                            <TaskExperiencePanel
                              learningVersion={experience.learningVersion}
                              mode="conversation"
                              showSummary={false}
                              sessionId={sessionId}
                              workspacePath={workspacePath}
                              items={experience.items}
                              reuse={experience.reuse.filter(
                                (reference) => reference.runId === runId,
                              )}
                              onDetail={experience.onDetail}
                              onReview={experience.onReview}
                              onFeedback={experience.onFeedback}
                            />
                          )}
                        </ExperienceDrawerTrigger>
                      ) : (
                        <TaskExperiencePanel
                          learningVersion={experience.learningVersion}
                          mode="conversation"
                          sessionId={sessionId}
                          summaryRunId={runId}
                          workspacePath={workspacePath}
                          items={experience.items}
                          reuse={
                            ledger.supported
                              ? []
                              : experience.reuse.filter((reference) => reference.runId === runId)
                          }
                          onDetail={experience.onDetail}
                          onReview={experience.onReview}
                          onFeedback={experience.onFeedback}
                        />
                      ))}
                    <ExperienceUsagePanel
                      learningVersion={ledger.learningVersion}
                      presentation="drawer"
                      sessionId={sessionId}
                      uses={ledger.uses.filter((use) => (use.hostRunId ?? use.runId) === runId)}
                      workspacePath={workspacePath}
                      onDetail={ledger.onDetail}
                      onFeedback={ledger.onFeedback}
                    />
                  </>
                ) : null
            : undefined
        }
        assistantLabel={
          parentRef ? `子智能体 · ${childParent?.name ?? session?.title ?? "执行记录"}` : undefined
        }
        onEditUserMessage={
          !activeRun && session?.status !== "archived" ? beginEditingUserMessage : undefined
        }
        onQuoteSelection={quoteIntoMainComposer}
        onAskInSideChat={
          sessionRef && session?.status !== "archived" ? quoteIntoSideChat : undefined
        }
        onOpenItem={onOpenItem}
        renderItem={(item, fallback) => {
          if (item.id === `provider-retry:${retryNotice?.runId}` && retryNotice) {
            return <ProviderRetryBanner notice={retryNotice} />;
          }
          if (item.kind !== "runBoundary" || item.status !== "failed") return fallback;
          const failureState = item.runId
            ? data.providerRetries[providerRetryKey(workspacePath, item.runId)]
            : undefined;
          const failureNotice =
            failureState?.lastFailure?.sessionId === sessionId
              ? failureState?.lastFailure
              : undefined;
          const diagnostic = modelCommunicationDiagnostic(item.detail ?? "");
          const status = providerStatusDiagnostic(item.detail ?? "");
          if (!failureNotice && !diagnostic && !status) return fallback;
          // The last retry describes an earlier attempt; a final local error takes priority.
          const failureDetail = !diagnostic && !status ? item.detail : undefined;
          const latestBoundary = items.findLast(
            (candidate) => candidate.kind === "runBoundary" && candidate.status !== "started",
          );
          const boundaryIndex = items.findIndex((candidate) => candidate.id === item.id);
          const originalRequest = items
            .slice(0, boundaryIndex)
            .findLast((candidate) => candidate.kind === "userMessage");
          const canRetry =
            latestBoundary?.id === item.id &&
            !activeRun &&
            session?.status !== "archived" &&
            !draft.trim() &&
            originalRequest?.kind === "userMessage" &&
            Boolean(originalRequest.text.trim());
          return (
            <ProviderFailureCard
              failureDetail={failureDetail}
              providerDetail={diagnostic?.providerDetail ?? status?.providerDetail}
              diagnosticText={item.detail}
              notice={failureNotice}
              httpStatus={status?.httpStatus}
              title={
                failureDetail
                  ? "运行失败"
                  : (diagnostic?.title ?? status?.title ?? "暂时无法连接模型")
              }
              canRetry={Boolean(canRetry)}
              onRetry={() => {
                if (originalRequest?.kind !== "userMessage" || draft.trim()) return;
                handleDraftChange(originalRequest.text);
                window.requestAnimationFrame(() => composerInputRef.current?.focus());
              }}
              onDiagnostics={() => openWorkbarTab("inspector")}
            />
          );
        }}
        emptyState={
          busy === "load-session" ? (
            <div className="conversation-empty-state">
              <h3>正在载入对话记录…</h3>
            </div>
          ) : sessionId ? (
            <div className="conversation-empty-state">
              <Sparkles aria-hidden="true" />
              <h3>这个会话还没有可见消息</h3>
              <p>继续输入后，消息和执行记录会显示在这里。</p>
            </div>
          ) : (
            <div className="conversation-empty-state conversation-empty-state--new">
              <span className="brand-mark brand-mark--large" role="img" aria-label="Pico" />
              <h2>{newTaskGreeting()}</h2>
              {legacyStorageBlocked && (
                <>
                  <InlineNotice tone="warning">
                    <strong>这个项目仍包含旧版会话数据</strong>
                    <br />
                    Pico 不会自动删除或混写这些历史。将旧数据目录移出 Pico
                    存储位置后重新加载，即可开始新任务。
                    {legacyStoragePath && (
                      <>
                        <br />
                        <code>{legacyStoragePath}</code>
                      </>
                    )}
                  </InlineNotice>
                  <div className="button-row">
                    {legacyStoragePath && (
                      <>
                        <Button
                          onClick={() =>
                            void copyText(legacyStoragePath).then(
                              () => actions.showMessage?.("已复制旧数据路径。"),
                              () => actions.showMessage?.("复制失败，请手动选择路径。", "error"),
                            )
                          }
                        >
                          复制旧数据路径
                        </Button>
                        <Button onClick={() => void actions.openWorkspace(legacyStoragePath)}>
                          打开旧数据目录
                        </Button>
                      </>
                    )}
                    <Button variant="quiet" onClick={() => navigate("/settings/data")}>
                      查看数据位置
                    </Button>
                  </div>
                </>
              )}
            </div>
          )
        }
      />
      {experience.learningVersion === 3 && experience.receipts.length > 0 && (
        <TaskExperiencePanel
          learningVersion={3}
          receipts={experience.receipts}
          mode="conversation"
          sessionId={sessionId}
          workspacePath={workspacePath}
          items={[]}
          reuse={[]}
          onDetail={experience.onDetail}
          onReview={experience.onReview}
          onFeedback={experience.onFeedback}
        />
      )}
      {experience.error && (
        <InlineNotice tone="error">
          {experience.error}{" "}
          <Button variant="quiet" onClick={() => void experience.refresh()}>
            重试
          </Button>
        </InlineNotice>
      )}
      {experience.supported && activeRun && (
        <TaskExperiencePanel
          learningVersion={experience.learningVersion}
          mode="conversation"
          sessionId={sessionId}
          items={experience.items}
          reuse={
            ledger.supported
              ? []
              : experience.reuse.filter((reference) => reference.runId === activeRun.id)
          }
          showSummary={false}
          workspacePath={workspacePath}
          onDetail={experience.onDetail}
          onReview={experience.onReview}
          onFeedback={experience.onFeedback}
        />
      )}
      {ledger.error && (
        <InlineNotice tone="error">
          {ledger.error}{" "}
          <Button variant="quiet" onClick={() => void ledger.refresh()}>
            重试
          </Button>
        </InlineNotice>
      )}
      <ExperienceUsagePanel
        learningVersion={ledger.learningVersion}
        presentation="drawer"
        sessionId={sessionId}
        uses={
          activeRun
            ? ledger.uses.filter((use) => (use.hostRunId ?? use.runId) === activeRun.id)
            : []
        }
        workspacePath={workspacePath}
        onDetail={ledger.onDetail}
        onFeedback={ledger.onFeedback}
      />
      {ledger.hasMore && (
        <Button variant="quiet" disabled={ledger.loading} onClick={() => void ledger.loadMore()}>
          加载更多使用记录
        </Button>
      )}
    </>
  );
}
