import { Button, IconButton } from "../ui/primitives.js";
import { Activity, CircleAlert, GitFork, RefreshCw } from "lucide-react";

export interface WorkbarGraphSummary {
  readonly graphId: string;
  readonly epoch: number;
  readonly phase: "open" | "finished";
  readonly headRevision: number;
  readonly createdAt: number;
  readonly finishedAt?: number | undefined;
  readonly counts: {
    readonly operators: number;
    readonly intents: number;
    readonly claims: number;
    readonly records: number;
    readonly resources: number;
    readonly wakes: number;
  };
}

export interface WorkbarGraphDetail {
  readonly summary: WorkbarGraphSummary;
  readonly operators: readonly {
    readonly operatorId: string;
    readonly role: string;
    readonly generation?: number;
    readonly description?: string | undefined;
    readonly childSessionId?: string | undefined;
    readonly profileId?: string | undefined;
  }[];
  readonly intents: readonly {
    readonly intentId: string;
    readonly operatorId: string;
    readonly instruction: string;
    readonly operatorGeneration?: number;
    readonly createdAtRevision?: number;
  }[];
  readonly claims: readonly {
    readonly claimId: string;
    readonly intentId: string;
    readonly state: string;
    readonly targetSessionId?: string | undefined;
  }[];
  readonly diagnostics: readonly {
    readonly diagnosticId: string;
    readonly phase: string;
    readonly subjectId: string;
    readonly classification: string;
    readonly state: string;
    readonly message: string;
    readonly nextRetryAt?: number;
  }[];
  readonly wakes: readonly {
    readonly wakeId: string;
    readonly status: string;
    readonly attemptCount: number;
    readonly lastError?: string;
  }[];
}

export interface WorkbarGraphTimelineItem {
  readonly id: string;
  readonly at: number;
  readonly kind: string;
  readonly status?: string | undefined;
  readonly subjectId?: string | undefined;
  readonly detail?: string | undefined;
}

export interface GraphWorkbarPanelProps {
  readonly graphs: readonly WorkbarGraphSummary[];
  readonly selectedGraphId?: string | undefined;
  readonly detail?: WorkbarGraphDetail | undefined;
  readonly timeline: readonly WorkbarGraphTimelineItem[];
  readonly loading: boolean;
  readonly error?: string | undefined;
  readonly onRefresh: () => void;
  readonly onSelectGraph: (graphId: string) => void;
  readonly onRetryWake?: ((wakeId: string) => void) | undefined;
}

export function GraphWorkbarPanel({
  graphs,
  selectedGraphId,
  detail,
  timeline,
  loading,
  error,
  onRefresh,
  onSelectGraph,
  onRetryWake,
}: GraphWorkbarPanelProps) {
  return (
    <section className="tool-panel tool-panel--graph" aria-label="Graph">
      <header className="tool-panel__header">
        <div>
          <span className="tool-panel__eyebrow">持久调度</span>
          <strong>Graph</strong>
        </div>
        <div className="tool-panel__header-meta">
          <span>{detail ? `epoch ${detail.summary.epoch}` : `${graphs.length} 个周期`}</span>
          <IconButton
            label="刷新 Graph"
            type="button"
            className="tool-panel__icon-button"
            aria-label="刷新 Graph"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw aria-hidden="true" size={15} />
          </IconButton>
        </div>
      </header>

      {error && (
        <p className="tool-panel__error" role="alert">
          <CircleAlert aria-hidden="true" size={14} />
          {error}
        </p>
      )}

      <div className="graph-panel__epochs" aria-label="Graph 周期">
        {graphs.map((graph) => (
          <Button
            variant="quiet"
            type="button"
            key={graph.graphId}
            data-active={graph.graphId === selectedGraphId || undefined}
            data-phase={graph.phase}
            onClick={() => onSelectGraph(graph.graphId)}
          >
            <span>e{graph.epoch}</span>
            <small>{graph.phase === "open" ? "运行中" : "已完成"}</small>
          </Button>
        ))}
      </div>

      <div className="tool-panel__scroll" aria-busy={loading}>
        {loading && !detail ? (
          <p className="tool-panel__state" role="status">
            正在读取 Graph…
          </p>
        ) : !detail ? (
          <div className="tool-panel__state">
            <GitFork aria-hidden="true" size={22} />
            <strong>没有调度周期</strong>
            <span>当前任务进入 Graph 模式后，持久调度事实会显示在这里。</span>
          </div>
        ) : (
          <>
            <GraphMetrics summary={detail.summary} />
            {(detail.diagnostics.some(({ state }) => state !== "resolved") ||
              detail.wakes.some(({ status }) => status === "needs_attention")) && (
              <section className="graph-panel__section" aria-label="需要处理">
                <div className="graph-panel__section-title">
                  <strong>需要处理</strong>
                  <span>
                    {detail.diagnostics.filter(({ state }) => state !== "resolved").length +
                      detail.wakes.filter(({ status }) => status === "needs_attention").length}
                  </span>
                </div>
                <ul className="graph-panel__diagnostics">
                  {detail.diagnostics
                    .filter(({ state }) => state !== "resolved")
                    .map((diagnostic) => (
                      <li key={diagnostic.diagnosticId}>
                        <div>
                          <strong>{diagnostic.phase}</strong>
                          <p>{diagnostic.message}</p>
                          <small>
                            {diagnostic.classification} · {diagnostic.subjectId}
                          </small>
                        </div>
                      </li>
                    ))}
                  {detail.wakes
                    .filter(({ status }) => status === "needs_attention")
                    .map((wake) => (
                      <li key={wake.wakeId}>
                        <div>
                          <strong>根唤醒已暂停</strong>
                          <p>{wake.lastError ?? "连续失败达到自动重试上限。"}</p>
                          <small>已尝试 {wake.attemptCount} 次</small>
                        </div>
                        <Button
                          variant="quiet"
                          type="button"
                          onClick={() => onRetryWake?.(wake.wakeId)}
                        >
                          重试
                        </Button>
                      </li>
                    ))}
                </ul>
              </section>
            )}
            {detail.summary.phase === "open" &&
              detail.operators.length === 0 &&
              detail.intents.length === 0 && (
                <div className="graph-panel__waiting" role="status">
                  <GitFork aria-hidden="true" size={18} />
                  <div>
                    <strong>Graph 已启动</strong>
                    <span>等待根 Agent 创建调度；简单任务也可能直接结束当前周期。</span>
                  </div>
                </div>
              )}
            <section className="graph-panel__section" aria-label="Operator">
              <div className="graph-panel__section-title">
                <strong>Operator</strong>
                <span>{detail.operators.length}</span>
              </div>
              <ul className="graph-panel__operators">
                {detail.operators.map((operator) => (
                  <li key={operator.operatorId}>
                    <span className="graph-panel__node" aria-hidden="true" />
                    <div>
                      <strong>{operator.role}</strong>
                      <small>{operator.profileId ?? operator.operatorId}</small>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
            <section className="graph-panel__section" aria-label="意图">
              <div className="graph-panel__section-title">
                <strong>意图</strong>
                <span>{detail.intents.length}</span>
              </div>
              <ul className="graph-panel__intents">
                {detail.intents.map((intent) => {
                  const claim = detail.claims.find(
                    (candidate) => candidate.intentId === intent.intentId,
                  );
                  return (
                    <li key={intent.intentId}>
                      <div>
                        <strong>{intent.instruction}</strong>
                        <small>{intent.operatorId}</small>
                      </div>
                      <span data-state={claim?.state ?? "planned"}>
                        {claim?.state ?? "planned"}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </section>
            <section className="graph-panel__section" aria-label="Graph 时间线">
              <div className="graph-panel__section-title">
                <strong>时间线</strong>
                <span>{timeline.length}</span>
              </div>
              <ol className="graph-panel__timeline">
                {timeline.map((item) => (
                  <li key={item.id}>
                    <Activity aria-hidden="true" size={13} />
                    <div>
                      <strong>{timelineLabel(item.kind)}</strong>
                      <small>
                        {formatTimestamp(item.at)}
                        {item.status ? ` · ${item.status}` : ""}
                      </small>
                      {item.detail && <p>{item.detail}</p>}
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          </>
        )}
      </div>
    </section>
  );
}

function GraphMetrics({ summary }: { readonly summary: WorkbarGraphSummary }) {
  const metrics = [
    ["意图", summary.counts.intents],
    ["执行", summary.counts.claims],
    ["产出", summary.counts.records],
    ["资源", summary.counts.resources],
  ] as const;
  return (
    <div className="graph-panel__metrics">
      {metrics.map(([label, value]) => (
        <div key={label}>
          <strong>{value}</strong>
          <span>{label}</span>
        </div>
      ))}
    </div>
  );
}

function timelineLabel(kind: string): string {
  const labels: Record<string, string> = {
    "graph.created": "周期创建",
    "graph.finished": "周期完成",
    "schedule.committed": "调度更新",
    "operator.provisioned": "Operator 就绪",
    "operator.stopped": "Operator 停止",
    "activation.claimed": "执行已认领",
    "activation.executing": "执行开始",
    "activation.cancelled": "执行取消",
    "record.committed": "正式产出",
    "resource.retained": "资源保留",
    "workspace.requested": "隔离工作区申请",
    "workspace.active": "隔离工作区就绪",
    "workspace.retained": "隔离工作区保留",
    "workspace.cleaned": "隔离工作区清理",
    "yield.registered": "根等待",
    "yield.resolved": "等待结束",
    "wake.enqueued": "根唤醒入队",
    "wake.settled": "根唤醒完成",
    "wake.attempted": "根唤醒尝试",
    "diagnostic.recorded": "调度诊断",
    "diagnostic.resolved": "诊断恢复",
  };
  return labels[kind] ?? kind;
}

function formatTimestamp(value: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(value);
}
