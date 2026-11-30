import type { RuntimeExecutionSummary } from "@pico/protocol";
import { useState } from "react";

type Slice = { id: string; label: string; value?: number; color: string };
const valid = (value?: number): value is number =>
  value !== undefined && Number.isFinite(value) && value >= 0;
const tokens = (value?: number) => (valid(value) ? value.toLocaleString("zh-CN") : "未知");
const duration = (value?: number) =>
  !valid(value)
    ? "耗时未知"
    : value < 1000
      ? `${Math.round(value)} 毫秒`
      : `${(value / 1000).toFixed(1)} 秒`;

function UsageRing({
  label,
  slices,
  unit,
  format,
}: {
  label: string;
  slices: Slice[];
  unit: string;
  format: (value?: number) => string;
}) {
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const known = slices.every((slice) => valid(slice.value));
  const total = known ? slices.reduce((sum, slice) => sum + slice.value!, 0) : undefined;
  const active = slices.find((slice) => slice.id === (hovered ?? focused));
  const shareText = (slice: Slice) =>
    total !== undefined && total > 0 && valid(slice.value)
      ? `${((slice.value / total) * 100).toFixed(1)}%`
      : "占比未知";
  let offset = 0;
  return (
    <div className="inspector-overview__chart" aria-label={label}>
      <div className="inspector-overview__ring">
        <svg viewBox="0 0 120 120" aria-hidden="true">
          <circle
            className="inspector-overview__ring-track"
            cx="60"
            cy="60"
            r="49"
            fill="none"
            strokeWidth="15"
          />
          {total !== undefined &&
            total > 0 &&
            slices.map((slice) => {
              const share = (slice.value! / total) * 100;
              const start = offset;
              offset += share;
              return share > 0 ? (
                <circle
                  key={slice.id}
                  data-segment={slice.label}
                  data-active={active?.id === slice.id}
                  data-dimmed={active !== undefined && active.id !== slice.id}
                  onMouseEnter={() => setHovered(slice.id)}
                  onMouseLeave={() => setHovered(null)}
                  cx="60"
                  cy="60"
                  r="49"
                  fill="none"
                  stroke={`var(${slice.color})`}
                  strokeWidth="15"
                  pathLength="100"
                  strokeDasharray={`${share} ${100 - share}`}
                  strokeDashoffset={-start}
                  transform="rotate(-90 60 60)"
                />
              ) : null;
            })}
        </svg>
        <div className="inspector-overview__ring-label" aria-live="polite">
          <strong>{format(active ? active.value : total)}</strong>
          <span>{active ? `${active.label} · ${shareText(active)}` : unit}</span>
        </div>
      </div>
      <dl className="inspector-overview__legend">
        {slices.map((slice) => (
          <div
            key={slice.id}
            data-slice={slice.id}
            tabIndex={0}
            role="group"
            aria-label={`${slice.label}：${format(slice.value)}，${shareText(slice)}`}
            data-active={active?.id === slice.id}
            data-dimmed={active !== undefined && active.id !== slice.id}
            onMouseEnter={() => setHovered(slice.id)}
            onMouseLeave={() => setHovered(null)}
            onFocus={() => setFocused(slice.id)}
            onBlur={() => setFocused(null)}
          >
            <dt>
              <i aria-hidden="true" style={{ background: `var(${slice.color})` }} />
              {slice.label}
            </dt>
            <dd>
              {format(slice.value)}
              <span className="inspector-overview__share"> · {shareText(slice)}</span>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function ExecutionUsageSummary({ summary }: { summary: RuntimeExecutionSummary }) {
  const cacheComplete =
    summary.cacheCoverage === "complete" &&
    valid(summary.inputTokens) &&
    valid(summary.cachedInputTokens) &&
    summary.cachedInputTokens <= summary.inputTokens;
  const tokenSlices: Slice[] = cacheComplete
    ? [
        {
          id: "cache",
          label: "缓存输入",
          value: summary.cachedInputTokens ?? 0,
          color: "--inspector-purple",
        },
        {
          id: "input",
          label: "非缓存输入",
          value: summary.inputTokens! - summary.cachedInputTokens!,
          color: "--inspector-teal",
        },
        {
          id: "output",
          label: "输出（含推理）",
          value: summary.outputTokens ?? 0,
          color: "--inspector-blue",
        },
      ]
    : [
        {
          id: "input",
          label: "输入",
          value: summary.inputTokens ?? 0,
          color: "--inspector-teal",
        },
        {
          id: "output",
          label: "输出（含推理）",
          value: summary.outputTokens ?? 0,
          color: "--inspector-blue",
        },
      ];
  const cacheStatus =
    summary.cacheCoverage === "complete"
      ? "完整"
      : summary.cacheCoverage === "partial"
        ? "部分"
        : "未记录";
  return (
    <section className="inspector-overview" aria-label="会话用量">
      <h3>会话累计用量</h3>
      <p className="inspector-overview__note">
        历次请求的已记录用量；同一段历史多次发送，会多次计入累计输入。
      </p>
      {summary.provenance && (
        <>
          <p className="inspector-overview__note">
            数据来源：本会话实际请求记录，包含重试与失败请求中已上报的用量。
          </p>
          <p className="inspector-overview__note">
            输入/输出完整上报 {summary.provenance.reportedAttempts} 次 · 部分上报{" "}
            {summary.provenance.partialAttempts} 次 · 结束后未上报{" "}
            {summary.provenance.missingAttempts} 次 · 记录待结算{" "}
            {summary.provenance.pendingAttempts} 次。
          </p>
          {summary.provenance.partialCoverageCalls > 0 && (
            <p className="inspector-overview__note">
              {summary.provenance.partialCoverageCalls}{" "}
              次调用的请求记录不完整，累计值可能缺少部分请求。
            </p>
          )}
          {summary.provenance.runtimeOnlyCalls > 0 && (
            <p className="inspector-overview__note">
              另有 {summary.provenance.runtimeOnlyCalls} 次模型调用仅有执行记录，未纳入累计。
            </p>
          )}
        </>
      )}
      <UsageRing label="会话 Token 组成" slices={tokenSlices} unit="Token" format={tokens} />
      {!cacheComplete && (
        <p className="inspector-overview__note">
          缓存记录不完整或不可用；已知缓存读取 {tokens(summary.cachedInputTokens)}{" "}
          Token，不计算缓存复用率。
        </p>
      )}
      {summary.meteredCalls < summary.modelCalls && (
        <p className="inspector-overview__note">
          部分调用没有 Token 用量记录（已计量 {summary.meteredCalls} / {summary.modelCalls}{" "}
          次），图中仅为已知用量。
        </p>
      )}
      <UsageRing
        label="累计记录耗时组成"
        slices={[
          {
            id: "model",
            label: `模型 · ${summary.modelCalls} 次`,
            value: summary.latencyMs ?? 0,
            color: "--inspector-blue",
          },
          {
            id: "tool",
            label: `工具 · ${tokens(summary.toolCalls)} 次`,
            value: summary.toolDurationMs ?? 0,
            color: "--inspector-teal",
          },
        ]}
        unit="累计耗时"
        format={duration}
      />
      <p className="inspector-overview__note">累计记录耗时，非会话实际时长；缺失记录不参与比例。</p>
      <dl className="inspector-overview__cost">
        <div>
          <dt>已知费用</dt>
          <dd>{valid(summary.costCNY) ? `¥${summary.costCNY.toFixed(4)}` : "费用未知"}</dd>
        </div>
      </dl>
      {summary.unpricedCalls > 0 && (
        <p className="inspector-overview__note">
          {summary.unpricedCalls} 次调用费用未知，已知费用不代表完整总额。
        </p>
      )}
      <details>
        <summary>完整用量明细</summary>
        <dl className="inspector-overview__facts">
          <div>
            <dt>模型请求</dt>
            <dd>{summary.modelCalls} 次</dd>
          </div>
          <div>
            <dt>最终失败请求</dt>
            <dd>{summary.failedCalls} 次</dd>
          </div>
          <div>
            <dt>已计量调用</dt>
            <dd>{summary.meteredCalls} 次</dd>
          </div>
          <div>
            <dt>费用未知调用</dt>
            <dd>{summary.unpricedCalls} 次</dd>
          </div>
          <div>
            <dt>输入 Token</dt>
            <dd>{tokens(summary.inputTokens)}</dd>
          </div>
          <div>
            <dt>输出 Token</dt>
            <dd>{tokens(summary.outputTokens)}</dd>
          </div>
          <div>
            <dt>缓存读取 Token</dt>
            <dd>{tokens(summary.cachedInputTokens)}</dd>
          </div>
          <div>
            <dt>缓存记录覆盖</dt>
            <dd>{cacheStatus}</dd>
          </div>
          <div>
            <dt>推理 Token（包含在输出中）</dt>
            <dd>{tokens(summary.reasoningTokens)}</dd>
          </div>
          {cacheComplete && summary.inputTokens! > 0 && (
            <div>
              <dt>输入 Token 缓存复用率</dt>
              <dd>{((summary.cachedInputTokens! / summary.inputTokens!) * 100).toFixed(1)}%</dd>
            </div>
          )}
          <div>
            <dt>已记录底层尝试</dt>
            <dd>{tokens(summary.physicalAttempts)} 次</dd>
          </div>
          <div>
            <dt>已记录重试</dt>
            <dd>{tokens(summary.retries)} 次</dd>
          </div>
          <div>
            <dt>工具调用</dt>
            <dd>{tokens(summary.toolCalls)} 次</dd>
          </div>
          <div>
            <dt>工具耗时</dt>
            <dd>{duration(summary.toolDurationMs)}</dd>
          </div>
          <div>
            <dt>模型耗时</dt>
            <dd>{duration(summary.latencyMs)}</dd>
          </div>
        </dl>
        <p className="inspector-overview__note">
          统计范围：整个会话。费用采用记录时的估算或已包含金额。
        </p>
      </details>
    </section>
  );
}
