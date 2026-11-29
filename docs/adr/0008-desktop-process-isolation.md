# ADR-0008：Desktop 进程隔离与 Preload allowlist

- 状态：Accepted
- 日期：2026-11-30
- 相关：[ADR-0003](./0003-local-daemon-execution-boundary.md)、`docs/decisions/21`、`docs/architecture/local-ipc-security.md`

## 背景

Electron Renderer 加载模型生成内容与远程资源，不能拥有 Node/文件系统/凭证能力。
Desktop 同时需要浏览器、Computer Use、artifact、终端与 Gateway 等高权限能力。

## 决策

1. `contextIsolation` 开启，Renderer 禁用 Node integration；Renderer 不持有 daemon token。
2. Renderer 只调用 `window.pico` 类型化 Preload 桥；Preload 只暴露固定 channel 与严格参数形状。
3. Main 校验受信任主窗口/主 frame 与 `DESKTOP_RUNTIME_METHODS` 显式 allowlist；
   不可从 `RUNTIME_METHODS` 派生 Renderer 可访问面。
4. 高权限操作（凭证、浏览器、Computer Use、artifact 写盘、Gateway 控制、terminal owner）
   只在 Main 执行。
5. 新增 Renderer 可调用方法必须同时更新 allowlist 与测试；不得绕过 Preload。
6. 远程管理/配对只在 Main 与 Gateway 之间，Renderer 仅能调用白名单管理方法。

## 后果

- 正面：模型输出/网页无法直接取得系统能力；IPC 面可审计。
- 负面：功能需经 Main 转发，命令注册/契约必须跨进程同步。
- 迁移：GOV-16 把命令契约移出 CLI，减少 Preload 对外壳包的依赖；
  GOV-29 日志只在 Main 输出，不进 Renderer。
- 验证：`tests/integration/desktop/{desktop-preload-bridge,desktop-domain-request-handlers,
  desktop-browser-authority,computer-use-type-revocation}.test.ts`。
