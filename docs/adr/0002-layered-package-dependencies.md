# ADR-0002：包分层与依赖方向

- 状态：Accepted
- 日期：2026-11-30
- 相关：[ADR-0003](./0003-local-daemon-execution-boundary.md)、[ADR-0005](./0005-pico-host-composition-root.md)、[ADR-0012](./0012-core-pure-primitives.md)

## 背景

monorepo 有 11 个 workspace 包与 2 个应用。审计确认实际依赖为 DAG：

```text
core
├── storage
├── runtime ── runtime-host
├── protocol ── transcript-replica / remote-client
└── pico-host ── cli / desktop / remote-gateway
```

`core` 零 workspace 依赖；`storage` 只依赖 `core`；`runtime` 依赖 `storage/core`；
`protocol` 只依赖 `core`。门禁 `PACKAGE_DEPENDENCY_LAYERS` 已编码大部分规则。

## 决策

1. 依赖只能指向更内层：`core` → `storage|runtime|protocol` → `runtime-host` →
   `pico-host` → 外壳；`remote-*` 复用 `protocol`（网关可依赖 `pico-host` 作为本机组合）。
2. `core` 不得依赖任何 workspace 包；`storage` 不得依赖 `runtime/runtime-host/pico-host`；
   `runtime` 不得依赖产品外壳或具体 Provider SDK；`protocol` 不得依赖执行/持久化实现。
3. 跨包只使用 `@pico/*` 公开 exports，不导入其他包 `src/`/`dist/`。
4. 任何新增反向边必须：写 ADR、在门禁加入带 owner 的例外、给出删除计划。
5. 同一包内实现优先相对导入；禁止从本包 index 值导入实现（避免隐藏循环）。

## 后果

- 正面：内层可独立测试/复用；外壳可替换；循环与跨层访问可机械检测。
- 负面：`pico-host` 体积大，组合根与产品服务仍在同一包；拆分需独立 ADR。
- 迁移：GOV-01 扩展门禁到 apps 与自引用；GOV-03 修两个隐藏循环；GOV-16 处理
  `desktop → cli`。
- 验证：`scripts/check-architecture-boundaries.mjs`（`scanWorkspacePackageBoundaries`、
  `scanTypeScriptValueImportCycles`）与 `tests/integration/engineering/architecture-boundaries.test.ts`。
