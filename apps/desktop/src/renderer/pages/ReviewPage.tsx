import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { TextField, SelectField } from "../ui/primitives.js";
import { isTerminalRunStatus } from "@pico/protocol";
import { FileCode2, FileDiff, History, RefreshCw, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  DesktopReviewOperationStorage,
  reviewOutcomeUnknown,
  type PersistedReviewOperation,
} from "../review-operation-storage.js";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Button } from "../ui/primitives.js";
import { EmptyState, InlineNotice } from "../components.js";
import type { ConversationItemView } from "../conversation/conversation-types.js";
import type { ChangeView } from "../model.js";
import { useRuntime } from "../runtime-context.js";
import {
  sessionHref,
  workspacePathFromSearch,
  workspaceSessionKey,
  type WorkspaceSessionRef,
} from "../workspace-session.js";

export function ReviewPage() {
  const { data, actions, busy, preview } = useRuntime();
  const location = useLocation();
  const navigate = useNavigate();
  const searchParams = new URLSearchParams(location.search);
  const workspacePath = workspacePathFromSearch(location.search) ?? "";
  const sessions = data.sessions.filter((session) => session.workspacePath === workspacePath);
  const requestedSessionId = searchParams.get("sessionId");
  const sessionId = requestedSessionId ?? sessions[0]?.id;
  const sessionRef =
    workspacePath && sessionId
      ? ({ workspacePath, sessionId } satisfies WorkspaceSessionRef)
      : undefined;
  const conversation = sessionRef ? data.conversations[workspaceSessionKey(sessionRef)] : undefined;
  const runs = data.runs
    .filter(
      (run) =>
        run.workspacePath === workspacePath &&
        run.sessionId === sessionId &&
        isTerminalRunStatus(run.status),
    )
    .sort((left, right) => right.startedAt - left.startedAt);
  const requestedRunId = searchParams.get("runId");
  const runId = runs.find((run) => run.id === requestedRunId)?.id ?? runs[0]?.id;
  const shellExecutions =
    conversation?.items.filter(
      (item): item is Extract<ConversationItemView, { readonly kind: "tool" }> =>
        item.kind === "tool" &&
        item.runId === runId &&
        ["bash", "shell", "terminal"].includes(item.toolName.toLowerCase()),
    ) ?? [];
  const scopeKey = JSON.stringify([workspacePath, sessionId]);
  const commentDraftKey = JSON.stringify(["pico-review-comment", workspacePath, sessionId, runId]);
  const operationStore = useMemo(() => new DesktopReviewOperationStorage(scopeKey), [scopeKey]);
  const restored = useMemo(() => {
    try {
      return { operation: operationStore.load(), error: undefined };
    } catch (cause) {
      return {
        operation: undefined,
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }, [operationStore]);
  const [operationState, setOperationState] = useState({ scope: scopeKey, ...restored });
  const recovery = operationState.scope === scopeKey ? operationState : restored;
  const [submitting, setSubmitting] = useState(false);
  const reviewInFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const currentScope = useRef(scopeKey);
  currentScope.current = scopeKey;
  useEffect(() => {
    setOperationState({ scope: scopeKey, ...restored });
    setSubmitting(false);
    reviewInFlight.current = false;
  }, [scopeKey, restored]);
  const [refresh, setRefresh] = useState(0);
  const reviewKey = JSON.stringify([workspacePath, sessionId, runId, refresh]);
  const [review, setReview] = useState<{
    key: string;
    changes: readonly ChangeView[];
    fingerprint: string;
  }>();
  const changes = preview
    ? (conversation?.changes ?? data.changes)
    : review?.key === reviewKey
      ? review.changes
      : [];
  const fingerprint = preview
    ? (conversation?.changeFingerprint ?? data.changeFingerprint)
    : review?.key === reviewKey
      ? review.fingerprint
      : undefined;
  const target = runId && fingerprint ? { workspacePath, runId, fingerprint } : undefined;
  const [selectedPath, setSelectedPath] = useState(changes[0]?.path);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [diff, setDiff] = useState<{
    key: string;
    path: string;
    patch: string;
    fingerprint: string;
  }>();
  const [commentDraft, setCommentDraft] = useState<{ key: string; value: string }>();
  const comment =
    commentDraft?.key === commentDraftKey
      ? commentDraft.value
      : (readReviewCommentDraft(commentDraftKey) ??
        (recovery.operation?.target.runId === runId ? (recovery.operation?.message ?? "") : ""));
  const [rewindOpen, setRewindOpen] = useState(false);
  const [rewindPreview, setRewindPreview] = useState<{
    readonly key: string;
    readonly checkpointId: string;
    readonly fingerprint: string;
    readonly changeCount: number;
  }>();
  useEffect(() => {
    setRewindOpen(false);
    setRewindPreview(undefined);
    setDiff(undefined);
    setError(undefined);
    if (preview || !runId || !sessionId) {
      setLoading(false);
      return;
    }
    let disposed = false;
    setLoading(true);
    void actions
      .queryReview(workspacePath, runId)
      .then((value) => {
        if (!disposed) setReview({ key: reviewKey, ...value });
      })
      .catch((cause: unknown) => {
        if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [actions, preview, refresh, reviewKey, runId, sessionId, workspacePath]);
  useEffect(() => {
    if (!changes.some((change) => change.path === selectedPath)) {
      setSelectedPath(changes[0]?.path);
    }
  }, [changes, selectedPath]);
  const selected = changes.find((change) => change.path === selectedPath);
  useEffect(() => {
    if (!selected || selected.patch !== undefined || !runId || !fingerprint) return;
    let disposed = false;
    void actions
      .queryReviewDiff(workspacePath, runId, selected.path)
      .then((value) => {
        if (disposed) return;
        if (value.fingerprint !== fingerprint) {
          setError("工作区内容已变化，请刷新审阅后重试。");
          return;
        }
        setDiff({ key: reviewKey, path: selected.path, patch: value.patch, fingerprint });
      })
      .catch((cause: unknown) => {
        if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      disposed = true;
    };
  }, [actions, fingerprint, refresh, reviewKey, runId, selected, workspacePath]);
  async function submitReview(decision: "approve" | "request_changes", retry = false) {
    if (reviewInFlight.current || recovery.error || (!retry && recovery.operation)) return;
    if (retry && !actions.supportsReviewIdempotency()) return;
    const operation: PersistedReviewOperation | undefined = retry
      ? recovery.operation
      : target
        ? {
            decision,
            ...(decision === "request_changes" ? { message: comment.trim() } : {}),
            target: { ...target, idempotencyKey: globalThis.crypto.randomUUID() },
          }
        : undefined;
    if (!operation || (operation.decision === "request_changes" && !operation.message)) return;
    const scope = scopeKey;
    let dispatched = false;
    reviewInFlight.current = true;
    setSubmitting(true);
    try {
      operationStore.save(operation);
      setOperationState({ scope, operation, error: undefined });
      dispatched = true;
      const accepted = await actions.reviewChanges(
        operation.decision,
        operation.message,
        operation.target,
      );
      if (!accepted) throw new Error("电脑未确认此审阅操作，请使用原操作重试。");
      if (!mounted.current || currentScope.current !== scope) return;
      operationStore.clear(operation.target.idempotencyKey);
      setOperationState({ scope, operation: undefined, error: undefined });
      if (operation.decision === "request_changes") {
        clearReviewCommentDraft(commentDraftKey);
        setCommentDraft({ key: commentDraftKey, value: "" });
      }
      setError(undefined);
      if (operation.decision === "request_changes" && sessionId)
        navigate(sessionHref({ workspacePath, sessionId }));
    } catch (cause) {
      if (!mounted.current || currentScope.current !== scope) return;
      let unknown = retry || (dispatched && reviewOutcomeUnknown(cause));
      if (dispatched && !unknown) {
        try {
          operationStore.clear(operation.target.idempotencyKey);
        } catch {
          unknown = true;
        }
      }
      if (!mounted.current || currentScope.current !== scope) return;
      setOperationState({ scope, operation: unknown ? operation : undefined, error: undefined });
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (currentScope.current === scope) {
        reviewInFlight.current = false;
        if (mounted.current) setSubmitting(false);
      }
    }
  }
  const reviewBlocked = submitting || Boolean(recovery.operation) || Boolean(recovery.error);
  const selectScope = (nextSession: string, nextRun?: string) => {
    const params = new URLSearchParams({ workspace: workspacePath, sessionId: nextSession });
    if (nextRun) params.set("runId", nextRun);
    navigate(`/review?${params}`);
  };
  return (
    <div className="page-stack review-page">
      <header className="review-page__heading">
        <h1>查看运行改动</h1>
        {sessionRef && (
          <Button variant="quiet" onClick={() => navigate(sessionHref(sessionRef))}>
            返回会话
          </Button>
        )}
      </header>
      <p>选择一次已结束的运行，查看它修改的文件，并确认结果或提出修改意见。</p>
      <section className="review-scope" aria-label="审阅范围">
        <div className="review-scope-field">
          任务
          <SelectField
            label="审阅任务"
            value={sessionId ?? ""}
            onValueChange={(value) => selectScope(value)}
            options={[
              { value: "", label: "选择任务", disabled: true },
              ...sessions.map((session) => ({ value: session.id, label: session.title })),
            ]}
          />
        </div>
        <div className="review-scope-field">
          运行
          <SelectField
            label="审阅运行"
            value={runId ?? ""}
            onValueChange={(value) => {
              if (sessionId) selectScope(sessionId, value);
            }}
            options={[
              { value: "", label: "没有已结束的运行", disabled: true },
              ...runs.map((run) => ({
                value: run.id,
                label: `${new Date(run.startedAt).toLocaleString()} · ${run.description} · ${run.id.slice(-8)}`,
              })),
            ]}
          />
        </div>
        <Button
          disabled={loading || Boolean(busy)}
          onClick={() => setRefresh((value) => value + 1)}
        >
          <RefreshCw aria-hidden="true" size={15} />
          刷新审阅
        </Button>
      </section>
      <p>文件已由工具写入工作区；这里核验本次运行的更改并记录审阅结果，不会重复写入文件。</p>
      {recovery.error && <InlineNotice tone="error">{recovery.error}</InlineNotice>}
      {recovery.operation && !submitting && (
        <InlineNotice tone="warning">
          原审阅结果未确认。原运行、评论和操作键已保留；刷新或重开页面不会创建新操作。
          <Button
            disabled={Boolean(busy) || !actions.supportsReviewIdempotency()}
            onClick={() => void submitReview(recovery.operation!.decision, true)}
          >
            使用原操作重试确认
          </Button>
          {!actions.supportsReviewIdempotency() && <span>请先升级电脑宿主并核对原对话。</span>}
        </InlineNotice>
      )}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      {loading ? (
        <p role="status">正在读取运行更改…</p>
      ) : !selected ? (
        <EmptyState
          icon={<FileDiff />}
          title="没有待审阅的更改"
          detail="请选择发生文件修改的任务和运行；聊天或只读运行可能没有更改。"
        />
      ) : (
        <div className="review-layout">
          <aside className="file-list" aria-label="已更改文件">
            <div className="file-list__header">
              <strong>更改</strong>
              <span>{changes.length} 个文件</span>
            </div>
            {changes.map((change) => (
              <AstryxButton
                label={change.path}
                variant="ghost"
                key={change.path}
                type="button"
                className={`pico-page-control ${change.path === selected.path ? "is-active" : ""}`}
                onClick={() => setSelectedPath(change.path)}
              >
                <FileCode2 aria-hidden="true" />
                <span>
                  <strong>{change.path.split("/").at(-1)}</strong>
                  <small>{change.path}</small>
                </span>
                <em>
                  +{change.additions} −{change.deletions}
                </em>
              </AstryxButton>
            ))}
          </aside>
          <section className="diff-workspace">
            <header className="diff-header">
              <div>
                <code>{selected.path}</code>
                <span>
                  <b>+{selected.additions}</b> <i>−{selected.deletions}</i>
                </span>
              </div>
              <Button onClick={() => setRewindOpen((value) => !value)}>
                <History aria-hidden="true" size={15} />
                回退更改
              </Button>
            </header>
            {rewindOpen && (!rewindPreview || rewindPreview.key === reviewKey) && (
              <div className="rewind-panel">
                <div>
                  <RotateCcw aria-hidden="true" />
                  <span>
                    <strong>
                      {rewindPreview
                        ? `将回退 ${rewindPreview.changeCount} 项更改`
                        : "回到最近检查点"}
                    </strong>
                    <small>
                      {rewindPreview
                        ? `指纹 ${rewindPreview.fingerprint}`
                        : "预览此会话最近检查点；执行时会重新验证指纹，冲突时不会写入。"}
                    </small>
                  </span>
                </div>
                {rewindPreview ? (
                  <Button
                    variant="danger"
                    disabled={Boolean(busy) || reviewBlocked}
                    onClick={() => {
                      if (sessionRef && rewindPreview.key === reviewKey)
                        void actions
                          .applyRewind(
                            sessionRef,
                            rewindPreview.checkpointId,
                            rewindPreview.fingerprint,
                          )
                          .then((targetSession) => {
                            if (targetSession) navigate(sessionHref(targetSession));
                          });
                    }}
                  >
                    确认回退更改
                  </Button>
                ) : (
                  <Button
                    disabled={Boolean(busy) || !sessionRef}
                    onClick={() => {
                      if (sessionRef)
                        void actions
                          .previewRewind(sessionRef)
                          .then((value) =>
                            setRewindPreview(value ? { key: reviewKey, ...value } : undefined),
                          );
                    }}
                  >
                    预览回退（Rewind）
                  </Button>
                )}
              </div>
            )}
            <pre className="diff-view" aria-label={`${selected.path} 的差异`}>
              <code>
                {diff?.key === reviewKey &&
                diff.path === selected.path &&
                diff.fingerprint === fingerprint
                  ? diff.patch
                  : renderPatch(selected)}
              </code>
            </pre>
            <div className="review-composer">
              <label htmlFor="review-comment">要求修改</label>
              <div className="input-action">
                <TextField
                  label="要求修改"
                  id="review-comment"
                  value={comment}
                  autoComplete="off"
                  onChange={(event) => {
                    const value = event.target.value;
                    setCommentDraft({ key: commentDraftKey, value });
                    writeReviewCommentDraft(commentDraftKey, value);
                  }}
                  placeholder="例如：保留现有错误类型，不要改变公开接口…"
                />
                <Button
                  disabled={
                    !comment.trim() || Boolean(busy) || reviewBlocked || !target || Boolean(error)
                  }
                  onClick={() => void submitReview("request_changes")}
                >
                  发送意见
                </Button>
              </div>
            </div>
            <footer className="review-footer">
              <span>
                指纹 <code>{fingerprint ?? "Runtime 未提供"}</code>
              </span>
              <div className="button-row">
                <Button
                  disabled={Boolean(busy) || !target || Boolean(error) || reviewBlocked}
                  onClick={() => void submitReview("approve")}
                >
                  批准更改
                </Button>
                <Button
                  variant="primary"
                  disabled={Boolean(busy) || !target || Boolean(error) || reviewBlocked}
                  onClick={() => void actions.applyChanges(target)}
                >
                  确认文件一致性
                </Button>
              </div>
            </footer>
            <section className="review-verification" aria-label="检查与验证证据">
              <div>
                <h3>文件完整性</h3>
                <p>指纹确认只验证审阅期间文件快照一致，不会运行测试或判断功能是否完成。</p>
              </div>
              <div>
                <h3>命令执行记录</h3>
                {shellExecutions.length === 0 ? (
                  <p>当前运行没有可识别的 Shell 命令记录。</p>
                ) : (
                  <ul>
                    {shellExecutions.map((item) => (
                      <li key={item.id}>
                        {item.toolName}：{shellExecutionStatus(item)}
                      </li>
                    ))}
                  </ul>
                )}
                {sessionRef && <Link to={sessionHref(sessionRef)}>打开会话查看原始命令与结果</Link>}
              </div>
              <div>
                <h3>功能验证</h3>
                <p>
                  尚未确认功能验证。命令执行成功不等于测试通过；此页面不会推断命令是否属于测试。
                </p>
              </div>
            </section>
          </section>
        </div>
      )}
    </div>
  );
}

function shellExecutionStatus(
  item: Extract<ConversationItemView, { readonly kind: "tool" }>,
): string {
  if (!item.result) return item.state === "active" ? "运行中" : "结果未知";
  switch (item.result.status) {
    case "succeeded":
      return "命令执行成功（不代表功能验证通过）";
    case "failed":
    case "rejected":
      return "命令失败";
    case "cancelled":
      return "已取消";
    case "interrupted":
      return "中断";
    default:
      return "结果未知";
  }
}

function readReviewCommentDraft(key: string): string | undefined {
  try {
    return globalThis.localStorage.getItem(key) ?? undefined;
  } catch {
    return;
  }
}

function writeReviewCommentDraft(key: string, value: string): void {
  try {
    globalThis.localStorage.setItem(key, value);
  } catch {
    return;
  }
}

function clearReviewCommentDraft(key: string): void {
  try {
    globalThis.localStorage.removeItem(key);
  } catch {
    return;
  }
}

function renderPatch(change: ChangeView): string {
  if (!change.patch) return "Runtime 未返回此文件的 diff 内容。";
  return change.patch;
}
