# ADR-0009：Remote 显式 allowlist，Gateway 与 Relay 职责分离

- 状态：Accepted
- 日期：2026-11-30
- 相关：`packages/protocol/src/{remote,relay}.ts`、`docs/remote/{mobile-direct,desktop-relay}.md`

## 背景

手机通过 HTTPS/WSS 直连或 Relay 访问电脑。网络面比本机 IPC 大，不能把全部本机方法
自动暴露；Relay 不应看到业务明文/授权决策。

## 决策

1. Remote 方法面是显式 allowlist（read/control/permissions），不从 `RUNTIME_METHODS` 派生；
   `host.admin`、终端、写操作需显式权限。
2. 配对：一次性短期 code，设备 token 只存手机 SecureStore；电脑只存摘要；
   公网不能批准配对或管理其他设备。
3. `remote-gateway` 负责 TLS/WSS、配对、设备授权、限流、结果脱敏、会话订阅；
   `RuntimeAccessSession` 不依赖 HTTP/WS/Electron，复用 `LocalRuntimeClient` 语义。
4. `remote-relay` 是盲中继：只转发加密帧；被控端控制通道独立；不解析业务协议。
5. 设备/权限变更关闭旧连接；撤销立即阻断后续请求，不回滚既有操作。
6. 断线只清理订阅，不取消任务；结果未知时不得自动重发。

## 后果

- 正面：最小网络面；Relay 泄露不产生业务明文；权限可撤销。
- 负面：新增远程能力需同时改 allowlist、手机客户端与测试。
- 迁移：GOV-17 若收紧 gateway 依赖，只允许协议/RuntimeClient 端口。
- 验证：`tests/integration/remote/*`、gateway pairing/authorization 测试、relay crypto 测试。
