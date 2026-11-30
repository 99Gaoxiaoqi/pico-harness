# ADR-0017：错误类别在 core，wire code 在协议

- 状态：Accepted
- 日期：2026-12-01
- 相关：[ADR-0002](./0002-layered-package-dependencies.md)、[ADR-0012](./0012-core-pure-primitives.md)、
  `docs/architecture/deviation-list.md`（DEV-11/16/17）、`docs/architecture/task-pool.md`（GOV-27）

## 背景

同一失败语义在多层各持一份：

- `protocol/runtime/errors.ts`、`remote-error.ts`、`remote-gateway/errors.ts`、
  `remote-relay` 的 `RelayError`、`pico-host/local-runtime-client.RuntimeClientError`
  各自定义 code 集合与状态/重试判定；`INVALID_PARAMS`/`CONFLICT` 等重复但无共享语义。
- `remote-gateway` 用一张 `allowed` 表把 code 重新映射到 HTTP 状态和 `retryable`，
  与协议层 code 集合平行维护。
- `finishReason` 在 core 是自由字符串；runtime 直接比较 SDK 的 `"length"`，
  host 比较 `"error"`/`"interrupted"`/`"other"`，SDK 拼写（`tool-calls`）未经归一化。

结果：调用方无法稳定区分“参数错误 / 冲突 / 不可用 / 超时 / 内部错误”，
重试与 UI 分支依赖字符串或 Provider 专用类。

## 决策

采用任务池 GOV-27 方案 A：**统一类别，各协议投影**。

1. `@pico/core/errors` 定义稳定类别
   `invalid_params | permission | not_found | conflict | unavailable | timeout | internal`
   及 `ERROR_CATEGORY_PROFILES`（默认 HTTP 状态与是否可重试）。类别描述调用方
   应如何处理失败，不包含任何 wire code、文案或传输实现。
2. wire code 仍由各协议拥有并保留前缀：daemon 用 `RUNTIME_ERROR_CODES`，remote 用
   `RemoteProtocolError` / gateway code，relay 用 `RelayError` code。
   各层维护**只读投影表**（`RUNTIME_ERROR_CATEGORIES`、`REMOTE_ERROR_CATEGORIES`、
   relay 本地表），把 code 映射到 core 类别；状态/重试默认值来自
   `ERROR_CATEGORY_PROFILES`，只允许显式、带注释的个案覆盖（如
   `FRAME_TOO_LARGE → 413`）。
3. 不要求替换 2,957 处裸 `throw new Error`；领域类保留。边界（RPC、Provider、
   Gateway、Relay）的错误必须能投影到类别。
4. `@pico/core/provider-errors` 定义归一化 `FinishReason`：
   `stop|length|tool_calls|content_filter|error|interrupted|other|unknown`。
   Provider 适配器在写入 `providerData`、诊断和 attempt 证据前调用
   `normalizeFinishReason`；runtime/宿主只使用 `isTruncatedFinishReason` /
   `isFailedFinishReason`，不得直接比较 SDK 字面量。core 类型不再暴露自由
   `finishReason: string`。
5. `remote-relay` 保持独立部署，但新增对零依赖 `@pico/core` 的声明依赖，
   只使用类别与画像；Relay 镜像构建同时编译并打包 core。Relay 不依赖 protocol
   或 runtime，也不改变其“不解析 E2EE 内容”的边界。
6. 防回归：
   - `tests/integration/engineering/error-category-projection.test.ts` 锁定
     每个 runtime/gateway/relay code 的类别、状态与重试契约；
   - `scripts/check-architecture-boundaries.mjs` 把
     `ERROR_CATEGORIES`、`ERROR_CATEGORY_PROFILES`、`normalizeFinishReason`、
     `isTruncatedFinishReason`、`isFailedFinishReason` 加入 canonical 名单，
     禁止各层重新定义；
   - relay 加入包依赖层级表，误加其他 workspace 依赖会被门禁拒绝。

## 后果

- 正面：状态/重试语义只有一个真源；新增协议 code 只需声明投影，无法漂移；
  `finishReason` 的 SDK 拼写差异被适配器吸收，runtime 与宿主无字面量分支。
- 负面：core 公开面增加 5 个导出；`remote-relay` 镜像多打包一个零依赖包；
  私有 wire code（如网关 `UNSUPPORTED_CAPABILITY`）仍需在各自层显式登记类别。
- 删除：gateway `allowed` 状态表、host 操作码 switch、runtime/host 的 SDK
  `finishReason` 字面量比较、core 的自由字符串 `finishReason` 字段。
- 验证：类别投影测试、canonical 原语门禁、remote/relay 集成测试。
