import { SelectField, SwitchField } from "../ui/primitives.js";
import { AlertTriangle, CheckCircle2, Folder, FolderGit2, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Button } from "../ui/primitives.js";
import { InlineNotice, StatusPill, WorkspaceModeBadge } from "../components.js";
import { requestConfirm } from "../confirm-dialog.js";
import { useRuntime } from "../runtime-context.js";
import type { DesktopDiagnosticReport } from "../runtime.js";
import type { ProviderView } from "../model.js";
import { workspaceDisplayName } from "../workspace-session.js";
import { formatRelative } from "../view-format.js";
import { defaultModelWebSearch } from "../web-search.js";
import { copyText } from "../clipboard.js";
import { ExternalTaskImportPanel } from "./ExternalTaskImportPanel.js";

export function DataSettingsPage() {
  const { data, actions, busy } = useRuntime();
  const [copyStatus, setCopyStatus] = useState("");
  const root = data.picoHome;
  const separator = root?.includes("\\") ? "\\" : "/";
  const childPath = (name: string) =>
    root ? `${root.replace(/[\\/]+$/u, "")}${separator}${name}` : "正在加载…";
  const taskDirectory = data.workspaces.find(
    (workspace) => workspace.path === data.workspacePath && workspace.temporary,
  )?.path;
  const pathActions = (path: string | undefined, label: string) => (
    <div className="settings-data-actions">
      <Button
        disabled={Boolean(busy) || !path}
        onClick={() => {
          if (path) void actions.openWorkspace(path);
        }}
      >
        打开{label}
      </Button>
      <Button
        disabled={!path}
        onClick={() => {
          if (path)
            void copyText(path).then(
              () => setCopyStatus(`已复制${label}路径`),
              () => setCopyStatus("复制失败，请手动选择路径"),
            );
        }}
      >
        复制{label}路径
      </Button>
    </div>
  );
  return (
    <div className="page-stack settings-page">
      <section className="page-intro">
        <div>
          <span className="eyebrow">系统</span>
          <h2>数据</h2>
          <p>查看 Pico 的本地数据位置。任务工作目录与会话记录分别保存。</p>
        </div>
      </section>
      <section className="settings-section" aria-labelledby="data-location-heading">
        <h3 id="data-location-heading">存储位置</h3>
        <div className="settings-list">
          <SettingRow title="应用数据目录" detail={root ?? "正在加载…"}>
            {pathActions(root, "数据文件夹")}
          </SettingRow>
          <SettingRow title="无项目任务文件" detail={childPath("temporary-workspace-<任务 ID>")}>
            <span>每个任务独立保存</span>
          </SettingRow>
          {taskDirectory && (
            <SettingRow title="当前无项目任务目录" detail={taskDirectory}>
              {pathActions(taskDirectory, "任务文件夹")}
            </SettingRow>
          )}
          <SettingRow
            title="会话与执行记录"
            detail={childPath(`workspaces${separator}<工作区标识>${separator}pico.sqlite`)}
          >
            <span>包含消息、执行历史和用量</span>
          </SettingRow>
        </div>
        <p className="settings-section__note">
          选择“无项目”后，首次发送消息时会自动创建任务目录。文件和会话跨重启保留，不会写入当前项目，也不会在退出时自动删除。
        </p>
        {copyStatus && <p role="status">{copyStatus}</p>}
      </section>
      <section className="settings-section">
        <h3>备份与恢复</h3>
        <p className="settings-section__note">
          先完全退出
          Pico，再备份整个应用数据目录。恢复时放回原位置后启动。此目录包含模型连接配置及凭证，请妥善保管。手动添加的项目文件位于各自目录，需要另外备份。
        </p>
      </section>
    </div>
  );
}

export function ExternalTasksSettingsPage() {
  return (
    <div className="page-stack settings-page">
      <ExternalTaskImportPanel />
    </div>
  );
}

export function SettingsPage() {
  const { data, actions, busy } = useRuntime();
  const webSearch = data.providerConfig.userDefaults.webSearch ?? {
    enabled: false,
    source: "model",
  };
  const searchCapability = defaultModelWebSearch(data.providerConfig);
  const searchDisabled = Boolean(busy) || !data.providerConfig.writable;
  return (
    <div className="page-stack settings-page">
      <section className="page-intro">
        <div>
          <span className="eyebrow">偏好</span>
          <h2>通用</h2>
          <p>设置 Pico Desktop 的通用偏好和后台行为。</p>
        </div>
      </section>
      <section className="settings-section" aria-labelledby="web-search-heading">
        <h3 id="web-search-heading">联网搜索</h3>
        <p className="settings-section__note">
          对所有项目生效，下一次运行生效。开启后允许模型按需搜索，不保证每次都联网；受当前任务网络权限限制。
        </p>
        <div className="settings-list">
          <SettingRow title="允许联网搜索" detail="关闭时不提供原生搜索或外部搜索工具">
            <Toggle
              checked={webSearch.enabled}
              disabled={searchDisabled}
              label="允许联网搜索"
              onChange={(enabled) => void actions.setWebSearch({ ...webSearch, enabled })}
            />
          </SettingRow>
          <SettingRow
            title="搜索来源"
            detail={
              webSearch.source === "external"
                ? "依赖现有 SEARCH_API_BASE 和 SEARCH_API_KEY 环境配置。"
                : "使用当前运行所选模型提供的原生搜索能力。"
            }
          >
            <SelectField
              label="搜索来源"
              className="select-control"
              value={webSearch.source}
              disabled={searchDisabled}
              onValueChange={(value) =>
                void actions.setWebSearch({
                  ...webSearch,
                  source: value === "external" ? "external" : "model",
                })
              }
              options={[
                { value: "model", label: "当前模型原生搜索" },
                { value: "external", label: "外部搜索服务" },
              ]}
            />
          </SettingRow>
          {webSearch.source === "model" && (
            <SettingRow title="用户默认模型的原生搜索" detail={searchCapability.detail}>
              <span className="health-status-text">
                {searchCapability.available ? "可用" : "不可用"}
              </span>
            </SettingRow>
          )}
        </div>
        {webSearch.source === "model" && (
          <p className="settings-section__note">
            工作区或会话选择其他模型时，以该模型能力为准。原生搜索无法逐次审批；任务需要审批或执行搜索拦截规则时，请选择外部搜索服务。
            <Link to="/settings/models">模型设置</Link>
          </p>
        )}
        {!data.providerConfig.writable && (
          <InlineNotice tone="warning">
            全局配置尚未完整加载，暂时无法修改联网搜索设置。
          </InlineNotice>
        )}
      </section>
      <section className="settings-section">
        <h3>桌面行为</h3>
        <div className="settings-list">
          <SettingRow
            title="登录时启动"
            detail={
              data.launchAtLogin === undefined
                ? "无法从系统读取当前状态"
                : "登录系统后在后台启动 Pico"
            }
          >
            {data.launchAtLogin === undefined ? (
              <StatusPill status="attention" />
            ) : (
              <Toggle
                checked={data.launchAtLogin}
                disabled={Boolean(busy)}
                label="登录时启动"
                onChange={(value) => void actions.setLaunchAtLogin(value)}
              />
            )}
          </SettingRow>
          <SettingRow
            title="关闭后行为"
            detail={
              data.backgroundMode === undefined
                ? "无法从系统读取当前状态"
                : "关闭主窗口时，选择继续在后台运行或完全退出"
            }
          >
            {data.backgroundMode === undefined ? (
              <StatusPill status="attention" />
            ) : (
              <SelectField
                label="关闭后行为"
                name="background-mode"
                className="select-control"
                value={data.backgroundMode ? "enabled" : "disabled"}
                disabled={Boolean(busy)}
                onValueChange={(value) => void actions.setBackgroundMode(value === "enabled")}
                options={[
                  { value: "enabled", label: "继续后台运行" },
                  { value: "disabled", label: "退出 Pico" },
                ]}
              />
            )}
          </SettingRow>
        </div>
        {data.notices.desktopPreferences && (
          <InlineNotice tone="warning">{data.notices.desktopPreferences}</InlineNotice>
        )}
      </section>
    </div>
  );
}

export function WorkspaceSettingsPage() {
  const { data, actions, busy } = useRuntime();
  const temporaryWorkspace = data.workspaces.find((workspace) => workspace.temporary === true);
  const projects = data.workspaces.filter((workspace) => workspace.temporary !== true);
  return (
    <div className="page-stack settings-page">
      <section className="page-intro">
        <div>
          <span className="eyebrow">偏好</span>
          <h2>项目</h2>
          <p>管理 Pico 可以访问的项目。这里的操作不会切换当前会话或新任务项目。</p>
        </div>
        <Button disabled={Boolean(busy)} onClick={() => void actions.registerWorkspace()}>
          <Plus aria-hidden="true" size={16} /> 添加项目
        </Button>
      </section>
      <section className="settings-section">
        <h3>无项目任务</h3>
        <div className="settings-list">
          <SettingRow
            title="Pico 私有任务空间"
            detail={
              temporaryWorkspace
                ? "会话和文件跨重启保留，由 Pico 自动维护"
                : "第一次创建无项目任务时自动准备"
            }
          >
            <StatusPill status={temporaryWorkspace ? "ready" : "disabled"} />
          </SettingRow>
        </div>
      </section>
      <section className="settings-section">
        <h3>已添加项目</h3>
        {projects.length === 0 ? (
          <div className="settings-empty">
            <Folder aria-hidden="true" />
            <div>
              <strong>还没有项目</strong>
              <p>添加本地文件夹后，它会出现在新任务的项目选择中。</p>
            </div>
          </div>
        ) : (
          <div className="workspace-settings-list">
            {projects.map((workspace) => (
              <article className="workspace-setting-item" key={workspace.path}>
                <span className="workspace-setting-item__icon">
                  {workspace.mode === "git" ? (
                    <FolderGit2 aria-hidden="true" />
                  ) : (
                    <Folder aria-hidden="true" />
                  )}
                </span>
                <div className="workspace-setting-item__identity">
                  <strong>{workspaceDisplayName(workspace.path, workspace)}</strong>
                  <span title={workspace.path}>{workspace.path}</span>
                </div>
                <div className="workspace-setting-item__status">
                  <WorkspaceModeBadge mode={workspace.mode} />
                  <span>{workspace.trusted ? "已信任" : "待信任"}</span>
                </div>
                <div className="workspace-setting-item__actions">
                  <Button
                    disabled={Boolean(busy)}
                    onClick={() => void actions.openWorkspace(workspace.path)}
                  >
                    打开文件夹
                  </Button>
                  <Button
                    disabled={Boolean(busy)}
                    onClick={async () => {
                      if (
                        await requestConfirm({
                          title: `在 ${workspace.path} 初始化 Pico 项目？`,
                          confirmLabel: "初始化",
                        })
                      )
                        void actions.initializeWorkspace(workspace.path);
                    }}
                  >
                    初始化
                  </Button>
                  <Button
                    disabled={Boolean(busy)}
                    onClick={async () => {
                      const action = workspace.trusted ? "撤销信任" : "信任";
                      if (
                        await requestConfirm({
                          title: `${action}项目「${workspaceDisplayName(workspace.path, workspace)}」？`,
                          confirmLabel: action,
                        })
                      )
                        void actions.trustWorkspace(workspace.path, !workspace.trusted);
                    }}
                  >
                    {workspace.trusted ? "撤销信任" : "信任"}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={Boolean(busy)}
                    onClick={async () => {
                      if (
                        await requestConfirm({
                          title: `从 Pico 项目列表移除「${workspaceDisplayName(workspace.path, workspace)}」？`,
                          body: "磁盘文件不会被删除。",
                          confirmLabel: "移除",
                          tone: "danger",
                        })
                      )
                        void actions.unregisterWorkspace(workspace.path);
                    }}
                  >
                    移除
                  </Button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

type ConnectionTestRecord = {
  readonly ok: boolean;
  readonly at: number;
};

const CONNECTION_TESTS_STORAGE_KEY = "pico.health.connection-tests";

function readConnectionTests(): Readonly<Record<string, ConnectionTestRecord>> {
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(CONNECTION_TESTS_STORAGE_KEY) ?? "{}",
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, ConnectionTestRecord] => {
        const record = entry[1] as Partial<ConnectionTestRecord> | null;
        return typeof record?.ok === "boolean" && typeof record.at === "number";
      }),
    );
  } catch {
    return {};
  }
}

function connectionTestTarget(provider: ProviderView, defaultRouteId?: string): string | undefined {
  const catalog = provider.availableModels ?? provider.models;
  const disabled = new Set(provider.disabledModels ?? []);
  const enabled = catalog.filter((model) => !disabled.has(model));
  return enabled.find((model) => `${provider.id}/${model}` === defaultRouteId) ?? enabled[0];
}

function connectionTestSummary(
  providers: readonly ProviderView[],
  tests: Readonly<Record<string, ConnectionTestRecord>>,
): string {
  const tested = providers.flatMap((provider) => {
    const test = tests[provider.id];
    return test ? [`${provider.id} ${test.ok ? "正常" : "失败"} · ${formatRelative(test.at)}`] : [];
  });
  if (tested.length > 0) return `上次测试：${tested.join("；")}`;
  return providers.length === 0 ? "还没有可测试的连接" : "尚未测试";
}

export function SystemSettingsPage() {
  const { data, actions, busy, connection, preview } = useRuntime();
  const providers = data.providerConfig.providers;
  const defaultRouteId =
    data.providerConfig.userDefaults.modelRouteId ?? data.providerConfig.defaultModelRouteId;
  const firstProvider = providers[0];
  const [connectionTests, setConnectionTests] = useState(readConnectionTests);
  const [testingAll, setTestingAll] = useState(false);
  const runConnectionTests = async () => {
    setTestingAll(true);
    try {
      const targets = providers.flatMap((provider) => {
        const model = connectionTestTarget(provider, defaultRouteId);
        return model ? [{ provider, model }] : [];
      });
      const results = await Promise.all(
        targets.map(async ({ provider, model }) => {
          const record = await actions.testProviderConnection(provider.id, model).then(
            (result): ConnectionTestRecord => ({ ok: result.ok, at: Date.now() }),
            (): ConnectionTestRecord => ({ ok: false, at: Date.now() }),
          );
          return [provider.id, record] as const;
        }),
      );
      setConnectionTests((current) => {
        const next = { ...current, ...Object.fromEntries(results) };
        if (!preview) {
          try {
            window.localStorage.setItem(CONNECTION_TESTS_STORAGE_KEY, JSON.stringify(next));
          } catch {
            // The in-memory result still applies when storage is unavailable.
          }
        }
        return next;
      });
    } finally {
      setTestingAll(false);
    }
  };
  const [diagnosticReport, setDiagnosticReport] = useState<DesktopDiagnosticReport>();
  const [diagnosticWorkspacePath, setDiagnosticWorkspacePath] = useState(
    () =>
      data.workspacePath ?? data.workspaces.find((workspace) => !workspace.temporary)?.path ?? "",
  );
  const diagnosticWorkspaces = data.workspaces.filter(
    (workspace) => !workspace.temporary || workspace.path === data.workspacePath,
  );
  const credentialIssues = data.providerConfig.providers.filter(
    (provider) =>
      provider.auth !== "none" && ["missing", "unsupported"].includes(provider.credentialStatus),
  );
  return (
    <div className="page-stack settings-page">
      <section className="page-intro">
        <div>
          <span className="eyebrow">系统</span>
          <h2>健康</h2>
          <p>查看当前运行主机的用户级连接与能力状态，不随聊天项目切换。</p>
        </div>
        <Button disabled={Boolean(busy)} onClick={() => void actions.reload()}>
          刷新状态
        </Button>
      </section>
      {credentialIssues.length > 0 && (
        <InlineNotice tone="warning">
          {credentialIssues.length} 个模型连接需要处理凭证：
          {credentialIssues.map((provider) => provider.id).join("、")}。
          <Link to="/settings/models">打开模型设置</Link>
        </InlineNotice>
      )}
      <section className="settings-section">
        <h3>当前状态</h3>
        <div className="settings-list">
          <SettingRow
            title="本地 Runtime"
            detail={connection.kind === "error" ? connection.detail : "本地任务执行服务的连接状态"}
          >
            <StatusPill status={connection.kind === "ready" ? "ready" : "attention"} />
          </SettingRow>
          <SettingRow title="连接验证" detail={connectionTestSummary(providers, connectionTests)}>
            <div className="settings-data-actions">
              {firstProvider ? (
                <>
                  {!providers.some((provider) => connectionTests[provider.id]) && (
                    <Link className="button" to={`/settings/models/${firstProvider.id}`}>
                      去测试
                    </Link>
                  )}
                  <Button
                    disabled={Boolean(busy) || testingAll}
                    onClick={() => void runConnectionTests()}
                  >
                    {testingAll ? "正在测试…" : "测试全部连接"}
                  </Button>
                </>
              ) : (
                <Link className="button" to="/settings/models">
                  添加连接
                </Link>
              )}
            </div>
          </SettingRow>
          <SettingRow title="模型连接" detail="只根据当前已加载的模型路由判断，不自动探测">
            {data.providerConfig.providers.length > 0 ? (
              <span className="health-status-text health-status-text--ready">已配置</span>
            ) : (
              <Link className="button" to="/settings/models">
                配置模型
              </Link>
            )}
          </SettingRow>
          <SettingRow
            title="权限与审批"
            detail="实际权限由每个会话的权限模式和操作系统授权共同决定"
          >
            <span className="health-status-text">由会话控制</span>
          </SettingRow>
          <SettingRow title="记忆" detail="用户级策略对所有项目生效，项目内容保持隔离">
            <Link className="button" to="/settings/memory">
              打开记忆设置
            </Link>
          </SettingRow>
        </div>
      </section>
      <section className="settings-section">
        <h3>模型与凭证</h3>
        <p className="settings-section__note">用户级连接配置；项目覆盖配置可在高级诊断中检查。</p>
        <div className="settings-list">
          {data.providerConfig.providers.map((provider) => (
            <SettingRow
              key={provider.id}
              title={provider.id}
              detail={
                provider.auth === "none"
                  ? "此连接无需凭证"
                  : provider.credentialStatus === "missing"
                    ? "缺少凭证，此连接可能无法调用"
                    : provider.credentialStatus === "unsupported"
                      ? "当前凭证方式不受支持"
                      : "已读取凭证配置，可用上方“测试全部连接”验证"
              }
            >
              <Link className="button" to={`/settings/models/${provider.id}`}>
                {provider.auth === "none"
                  ? "无需凭证"
                  : provider.credentialStatus === "missing" ||
                      provider.credentialStatus === "unsupported"
                    ? "处理凭证"
                    : "查看配置"}
              </Link>
            </SettingRow>
          ))}
          {data.providerConfig.providers.length === 0 && (
            <SettingRow title="模型配置" detail="尚无已加载的用户级连接">
              <Link className="button" to="/settings/models">
                配置模型
              </Link>
            </SettingRow>
          )}
        </div>
        {data.notices.providers && (
          <InlineNotice tone="warning">{data.notices.providers}</InlineNotice>
        )}
      </section>
      <section className="settings-section">
        <h3>扩展能力</h3>
        <p className="settings-section__note">用户级 MCP 配置，不代表实时探测结果。</p>
        <div className="settings-list">
          {data.mcpScope.userItems.map((server) => (
            <SettingRow
              key={server.id}
              title={server.name}
              detail={server.description || server.meta || "MCP 服务"}
            >
              <span className="health-status-text">
                {server.state === "attention"
                  ? "需要处理"
                  : server.state === "disabled"
                    ? "未启用"
                    : "已配置"}
              </span>
            </SettingRow>
          ))}
          {data.mcpScope.userItems.length === 0 && (
            <SettingRow
              title="MCP"
              detail="当前范围没有已加载的 MCP 服务；未配置可选扩展不属于故障"
            >
              <span className="health-status-text">未配置</span>
            </SettingRow>
          )}
        </div>
        {!data.mcpScope.workspacePath && data.notices.mcp && (
          <InlineNotice tone="warning">{data.notices.mcp}</InlineNotice>
        )}
        <Link className="button" to="/extensions/mcp">
          管理扩展
        </Link>
      </section>
      <details className="settings-section health-report__raw">
        <summary>高级诊断</summary>
        <p className="settings-section__note">
          按需检查项目环境、本地存储和资源路径。不会发起模型请求或修复数据。
        </p>
        <div className="settings-list">
          <SettingRow title="诊断项目" detail="只决定本次检查范围，不会切换当前会话">
            <SelectField
              label="选择诊断项目"
              className="select-control"
              value={diagnosticWorkspacePath}
              onValueChange={(value) => {
                setDiagnosticWorkspacePath(value);
                setDiagnosticReport(undefined);
              }}
              options={[
                { value: "", label: "选择项目" },
                ...diagnosticWorkspaces.map((workspace) => ({
                  value: workspace.path,
                  label: workspace.temporary
                    ? "当前无项目任务"
                    : workspaceDisplayName(workspace.path, workspace),
                })),
              ]}
            />
          </SettingRow>
          <SettingRow title="检查项目环境" detail="检查模型、凭证、Node、任务运行与本地存储">
            <div className="button-row">
              <Button
                disabled={Boolean(busy) || !diagnosticWorkspacePath}
                onClick={() =>
                  void actions
                    .runDiagnostics("runtime", diagnosticWorkspacePath)
                    .then(setDiagnosticReport)
                }
              >
                开始检查
              </Button>
              <Button
                disabled={Boolean(busy) || !diagnosticWorkspacePath}
                onClick={() =>
                  void actions
                    .runDiagnostics("resources", diagnosticWorkspacePath)
                    .then(setDiagnosticReport)
                }
              >
                扫描本地资源
              </Button>
            </div>
          </SettingRow>
        </div>
        {!diagnosticWorkspacePath && (
          <p className="settings-section__note">添加项目后可以检查目录、配置和本地资源。</p>
        )}
        {diagnosticReport && <DiagnosticReport report={diagnosticReport} />}
      </details>
    </div>
  );
}

function DiagnosticReport({ report }: { readonly report: DesktopDiagnosticReport }) {
  const visibleChecks = report.checks.filter(
    (check) => check.id !== "provider" && check.id !== "env-file",
  );
  return (
    <section className="health-report" aria-label="诊断结果">
      <header>
        <div>
          {report.healthy ? (
            <CheckCircle2 aria-hidden="true" />
          ) : (
            <AlertTriangle aria-hidden="true" />
          )}
          <span>
            <strong>{report.healthy ? "本次检查未发现阻断性错误" : "发现需要处理的问题"}</strong>
            <small>
              {report.kind === "runtime" ? "运行环境检查" : "本地资源扫描"} · {visibleChecks.length}{" "}
              项
            </small>
          </span>
        </div>
      </header>
      <div className="health-check-list">
        {visibleChecks.map((check) => (
          <article key={check.id} data-status={check.status}>
            {check.status === "ok" ? (
              <CheckCircle2 aria-hidden="true" />
            ) : (
              <AlertTriangle aria-hidden="true" />
            )}
            <span>
              <strong>{diagnosticLabel(check.id, check.label)}</strong>
              <small>{diagnosticSummary(check.summary)}</small>
              {check.recommendation && <p>{diagnosticSummary(check.recommendation)}</p>}
            </span>
            <em>{diagnosticStatusLabel(check.status)}</em>
          </article>
        ))}
      </div>
      <details className="health-report__raw">
        <summary>查看原始报告</summary>
        <pre>{report.output}</pre>
      </details>
    </section>
  );
}

function diagnosticLabel(id: string, fallback: string): string {
  return (
    (
      {
        cwd: "任务位置",
        "env-file": "环境文件",
        model: "默认模型",
        configuration: "模型配置",
        "base-url": "模型路由",
        "api-key": "模型凭证",
        node: "Node.js",
        "runtime-ledger": "运行记录",
        "task-runtime": "任务 Runtime",
        storage: "本地存储",
        preview: "预览模式",
      } as Readonly<Record<string, string>>
    )[id] ?? fallback
  );
}

function diagnosticSummary(value: string): string {
  return value
    .replace(/\s*\(ok\)/giu, "")
    .replace(/\bfound\b/giu, "已找到")
    .replace(/\bmissing for\b/giu, "未找到：")
    .replace(/\bmissing\b/giu, "未找到")
    .replace(/\bhealthy\b/giu, "正常")
    .replace(/\bunavailable\b/giu, "不可用")
    .replace(/\bprovided by user configuration\b/giu, "由用户配置提供")
    .replace(/\bavailable from config\b/giu, "已由配置文件提供")
    .replace(/\bavailable from environment\b/giu, "已由环境变量提供")
    .replace(/\bavailable from keychain\b/giu, "已由系统凭证提供")
    .replace(/provider\(s\)/giu, "个模型连接")
    .replace(/session\(s\)/giu, "个会话")
    .replace(/schema present/giu, "数据结构正常")
    .replace(/default source=user/giu, "默认来源=用户配置")
    .replace(/default source=built-in/giu, "默认来源=内建配置")
    .replaceAll("; ", "；");
}

function diagnosticStatusLabel(
  status: DesktopDiagnosticReport["checks"][number]["status"],
): string {
  return status === "ok"
    ? "正常"
    : status === "warning"
      ? "注意"
      : status === "error"
        ? "错误"
        : "不可用";
}

function Toggle({
  checked,
  onChange,
  label,
  disabled,
}: {
  readonly checked: boolean;
  readonly onChange: (value: boolean) => void;
  readonly label: string;
  readonly disabled?: boolean;
}) {
  return (
    <SwitchField label={label} checked={checked} disabled={disabled} onCheckedChange={onChange} />
  );
}

function SettingRow({
  title,
  detail,
  children,
}: {
  readonly title: string;
  readonly detail: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="setting-row">
      <div>
        <strong>{title}</strong>
        <span>{detail}</span>
      </div>
      {children}
    </div>
  );
}
