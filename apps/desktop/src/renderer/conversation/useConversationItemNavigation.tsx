import { useCallback } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { NavigateFunction } from "react-router-dom";
import type { WorkspaceSessionRef } from "../workspace-session.js";
import { subagentSessionHref } from "./subagent-navigation.js";
import type { ConversationInspectorView, ConversationItemView } from "./types.js";

export interface ConversationItemNavigationOptions {
  readonly sessionId: string | undefined;
  readonly workspacePath: string;
  readonly sessionRef: WorkspaceSessionRef | undefined;
  readonly navigate: NavigateFunction;
  readonly setInspector: Dispatch<SetStateAction<ConversationInspectorView | undefined>>;
}

/** 会话条目点击：审批/提示定位、变更页、发现与工具详情、子代理会话跳转。 */
export function useConversationItemNavigation(
  options: ConversationItemNavigationOptions,
): (item: ConversationItemView) => void {
  const { sessionId, workspacePath, sessionRef, navigate, setInspector } = options;
  return useCallback(
    (item: ConversationItemView) => {
      if (item.kind === "approval") {
        document.querySelector(".conversation-interaction-slot")?.scrollIntoView({ block: "end" });
        return;
      }
      if (item.kind === "prompt") {
        document.querySelector(".conversation-interaction-slot")?.scrollIntoView({ block: "end" });
        return;
      }
      if (item.kind === "changes") {
        const params = new URLSearchParams({ workspace: workspacePath });
        if (sessionId) params.set("sessionId", sessionId);
        navigate(`/review?${params.toString()}`);
        return;
      }
      if (item.kind === "discovery" && sessionId) {
        setInspector({
          title: "代码探索",
          subtitle: `${item.depth} · ${item.phase} · ${item.status}`,
          content: (
            <div>
              <p>{item.objective}</p>
              <p>
                {item.inspectedFiles} 个文件 · {item.evidenceCount} 条证据 · {item.openQuestions}{" "}
                个待确认问题
              </p>
              {item.reason && <p>{item.reason}</p>}
            </div>
          ),
        });
        return;
      }
      if (item.kind === "tool") {
        const result = item.result;
        const evidenceUri = result?.evidence?.uri;
        const inspectorContent = (content: string) => (
          <div>
            {result && (
              <p>
                状态：{result.status} · 原始大小：{result.rawSizeBytes} bytes · SHA-256：
                <code>{result.sha256}</code>
                {result.deliveryTruncated ? " · Host 投影已截断" : ""}
              </p>
            )}
            {evidenceUri && <p>旧 Evidence 引用（仅保留元数据，不可回读）：{evidenceUri}</p>}
            <pre className="conversation-inspector-output">{content}</pre>
          </div>
        );
        setInspector({
          title: item.title,
          subtitle: item.toolName,
          content: inspectorContent(item.output ?? item.detail ?? "没有可显示的输出。"),
        });
        return;
      }
      if (item.kind === "subagent") {
        if (!sessionRef) return;
        const href = subagentSessionHref(item, sessionRef);
        if (href) navigate(href);
      }
    },
    [navigate, sessionId, sessionRef, setInspector, workspacePath],
  );
}
