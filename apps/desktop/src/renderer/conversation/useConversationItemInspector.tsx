import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { WorkspaceSessionRef } from "../workspace-session.js";
import type { ConversationInspectorView, ConversationItemView } from "./conversation-types.js";
import { subagentSessionHref } from "./subagent-navigation.js";

export interface ConversationItemInspector {
  readonly inspector: ConversationInspectorView | undefined;
  readonly inspectorTab: "timeline" | "overview";
  readonly setInspectorTab: (tab: "timeline" | "overview") => void;
  readonly openItem: (item: ConversationItemView) => void;
}

/** Transcript item drill-downs (tool output, discovery, subagents). */
export function useConversationItemInspector({
  workspacePath,
  sessionId,
  sessionRef,
}: {
  readonly workspacePath: string;
  readonly sessionId: string | undefined;
  readonly sessionRef: WorkspaceSessionRef | undefined;
}): ConversationItemInspector {
  const navigate = useNavigate();
  const [inspector, setInspector] = useState<ConversationInspectorView>();
  const [inspectorTab, setInspectorTab] = useState<"timeline" | "overview">("timeline");
  useEffect(() => {
    setInspector(undefined);
    setInspectorTab("timeline");
  }, [workspacePath, sessionId]);

  const openItem = useCallback(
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
    [navigate, sessionId, sessionRef, workspacePath],
  );

  return { inspector, inspectorTab, setInspectorTab, openItem };
}
