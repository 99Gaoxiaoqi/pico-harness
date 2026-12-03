# 治理任务池

> 审计日期：2026-11-30。输入：`architecture-map.md`、`dependency-graph.md`、
> `duplication-inventory.md`、`deviation-list.md`、ADR 0001–0012。
> 本池供多个 worker 并行执行；每个任务必须闭环：**迁移调用方 + 删除旧实现 + 防回归约束**。
> 只读审计时仓库未安装 `node_modules`，因此未实际运行 `check:architecture`/typecheck；
> 任务中的“基线”指执行前应跑的既有测试，不是本次已验证结果。

## 0. 使用方式

### 0.1 批次

| 批次          | 目标                             | 任务                                       |
| ------------- | -------------------------------- | ------------------------------------------ |
| W0 基础       | 门禁、原语、循环、构建、决策     | GOV-01/02/03/04/32/34                      |
| W1 删除重复   | 每次删除一类平行实现             | GOV-05/06/07/08/09/10/11/12/13/15/23/31/33 |
| W2 边界重划   | 公开面、外壳/宿主、宿主 god 服务 | GOV-14/16/17/18/19/25/26/27/28/29          |
| W3 状态与命名 | Renderer 拆分、页面拆分、命名    | GOV-20/21/22/24/30                         |

### 0.2 串行/并行规则

- **门禁文件串行**：`scripts/check-architecture-boundaries.mjs` 及其测试同一时间只允许一个
  owner（GOV-01 → GOV-03/14/16/27）。其他 worker 只能向 owner 提需求，不直接改该文件。
- **core 导出串行**：`packages/core/src/index.ts`、`packages/core/package.json` 同一时间
  一个 owner（GOV-02 → GOV-07/08/27/29）。
- **package.json 串行（按包）**：同一包的 `exports`/`dependencies` 由同一 owner 修改。
  GOV-14/15/16 都改 `packages/cli/package.json`，必须串行。
- **Renderer store 串行**：`apps/desktop/src/renderer/runtime.ts` 由 GOV-20→21→22 串行；
  GOV-24 在 21 之后。
- **可按文件并行**：GOV-05（helpers）与 GOV-06（format/hash）文件不重叠；
  GOV-25（desktop-runtime-service）与 GOV-26（agent-runtime）文件不重叠；
  GOV-23（UI 原语/CSS）与 GOV-20（store）文件基本不重叠。
- **lockfile**：本池不新增 package，禁止无必要改 `package-lock.json`。若确需，单独一个
  串行任务并先通知协调者。

### 0.3 完成定义（每条任务通用）

1. 旧调用方全部迁移；类型检查通过（相关包 + root）。
2. 旧实现、旧导出、旧注释、旧白名单条目删除；禁止保留 shim/别名。
3. 新增防回归门禁或测试；测试能在旧实现上失败、在新实现上通过。
4. 运行风险匹配的验证：至少 1 条相关集成测试 + `npm run lint`
   （若任务改公共类型/边界，追加 `npm run typecheck` 与对应 app typecheck）。
5. 更新 `ARCHITECTURE.md`/相关文档或 ADR；若与本文冲突，先更新本文再改代码。

### 0.4 优先级说明

P0 = 立即做，消除真实分叉或门禁失效；P1 = 高价值边界/状态治理；P2 = 低风险清理。

## 1. 任务索引

| ID     | 标题                                               | 原则     | 规模 | 优先级 | 依赖      | 并行组          |
| ------ | -------------------------------------------------- | -------- | ---- | ------ | --------- | --------------- |
| GOV-01 | 门禁硬化：自引用、cycle、apps、死白名单            | P7/P4    | S    | P0     | —         | gate            |
| GOV-02 | core 纯原语基座（json/errors/backoff/text）        | P1/P2    | M    | P0     | —         | core-exports    |
| GOV-03 | 消除 2 个自引用值循环                              | P4/P7    | S    | P1     | GOV-01    | gate            |
| GOV-04 | 统一 tsconfig 基座与严格度                         | P7       | M    | P1     | —         | build           |
| GOV-05 | 收敛 `isRecord`/`errorMessage`/`isNodeCode`        | P1/P2/P6 | M    | P0     | GOV-02    | helpers         |
| GOV-06 | 收敛格式化/截断/哈希工具                           | P1/P2/P6 | S    | P1     | GOV-02    | helpers         |
| GOV-07 | 退避/重试计算统一                                  | P1/P2    | S/M  | P1     | GOV-02    | core-exports    |
| GOV-08 | deadline/async 下沉 core，删双实现                 | P1/P4/P6 | M    | P0     | GOV-02    | core-exports    |
| GOV-09 | 原子写 phase 1：storage sync + Desktop 偏好        | P1/P2    | M    | P1     | —         | storage         |
| GOV-10 | 原子写 phase 2：secure/workspace 策略层            | P1/P2    | M    | P2     | GOV-09    | storage         |
| GOV-11 | 版本化 JSON 配置 Store primitive                   | P1/P2    | M    | P1     | GOV-09    | storage         |
| GOV-12 | Media 引用 `registeredMedia` 收敛                  | P1/P6    | S    | P1     | GOV-02    | media           |
| GOV-13 | Transcript 入口类型单一来源                        | P1/P2    | M    | P0     | —         | transcript      |
| GOV-14 | 公开导出裁剪 + 导出预算测试                        | P3/P6    | M    | P0     | GOV-01/16 | package-exports |
| GOV-15 | 删除 `@deprecated` 适配器                          | P6       | S    | P2     | GOV-14    | package-exports |
| GOV-16 | 命令契约中立化，消除 desktop→cli                   | P4/P6    | M    | P0     | GOV-01    | package-exports |
| GOV-17 | CLI↔host 边界决策与 allowlist                      | P4/P7    | M    | P1     | GOV-01    | boundary        |
| GOV-18 | storage 内容语义下沉（Markdown/artifact）          | P3/P4    | M    | P2     | GOV-12    | storage         |
| GOV-19 | 工作区身份/路径命名收敛                            | P1/P5    | S    | P2     | —         | boundary        |
| GOV-20 | Renderer store phase A：pending-send/文件/Provider | P5/P3    | M    | P0     | —         | renderer-store  |
| GOV-21 | Renderer store phase B：会话/消息/事件             | P5/P3    | M    | P0     | GOV-20    | renderer-store  |
| GOV-22 | Renderer store phase C：记忆/经验/用量             | P5/P3    | M    | P0     | GOV-21    | renderer-store  |
| GOV-23 | 设计系统原语拆分 + token 门禁                      | P1/P3/P7 | M    | P0     | —         | renderer-ui     |
| GOV-24 | ConversationPage 拆分                              | P5/P3    | M    | P1     | GOV-21    | renderer-store  |
| GOV-25 | desktop-runtime-service 拆分 phase 1               | P5/P3    | M    | P1     | —         | host-services   |
| GOV-26 | agent-runtime 拆分                                 | P5/P3    | M    | P1     | —         | host-services   |
| GOV-27 | 错误分类/wire 映射 + finishReason                  | P1/P2    | M    | P1     | GOV-02    | core-exports    |
| GOV-28 | 环境变量 schema 与 allowlist                       | P1/P7    | M    | P2     | GOV-02    | host-runtime    |
| GOV-29 | 日志端口与 console 收敛                            | P1/P7    | M    | P2     | GOV-02    | core-exports    |
| GOV-30 | 命名规则 + 高混淆项重命名                          | P5       | S    | P2     | —         | naming          |
| GOV-31 | 生成物 freshness 门禁                              | P1/P7    | S    | P2     | —         | build           |
| GOV-32 | 架构文档漂移修复                                   | P1       | S    | P1     | —         | docs            |
| GOV-33 | 进程级状态标记与评审                               | P2/P4    | S/M  | P2     | —         | state           |
| GOV-34 | 记忆/经验四域所有权 ADR                            | P1/P4    | S    | P1     | —         | docs（待确认）  |

## 2. Top 10 高价值任务（一句话）

1. **GOV-01**：让架构门禁看得见自引用循环、apps 依赖与死白名单，恢复“可执行规范”。
2. **GOV-05**：删除 120+ 个 `isRecord`/`errorMessage`/`isNodeCode` 本地副本，建立唯一原语。
3. **GOV-08**：把 deadline/async 下沉 core，删除 storage 复制与 runtime 专属导出的外壳依赖。
4. **GOV-13**：Transcript 入口类型只留 core 一份，禁止 host 手工复制联合类型。
5. **GOV-14**：裁掉 87 个无消费者的 subpath exports，把“内部”真正变回内部。
6. **GOV-20/21/22**：把 4,749 行 `useRuntimeStore` 按域拆成可独立修改的 action/hook。
7. **GOV-23**：拆分通用 UI 原语并加 token 门禁，阻止设计系统继续分叉。
8. **GOV-16**：把 Slash Command 契约移出 CLI，消除 Desktop 反向依赖外壳。
9. **GOV-07**：统一 14 处退避公式，先合并两处逐字重复。
10. **GOV-11**：用一个版本化 JSON Store primitive 收敛 8 套配置读写。

## 3. 需要产品/架构决策的事项（待确认）

| 决策                                                  | 任务       | 现状                                                                                       | 选项                                                                      |
| ----------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| CLI 是否允许进程内直接使用 host 纯服务/本地 FileIndex | GOV-17     | 已决策 A（[ADR-0016](../adr/0016-cli-thin-client-boundary.md)）：瘦客户端 + 分类 allowlist | A 保持瘦客户端（全部走 RPC/纯协议）；B 明确允许只读纯服务并门禁 allowlist |
| Slash Command 实现的归属                              | GOV-16     | 实现位于 `@pico/cli`，Desktop 值依赖                                                       | A 新建 `@pico/commands`；B 契约进 protocol、实现留 CLI 并写 ADR 例外      |
| 记忆/任务经验/执行学习/反馈是否合并域                 | GOV-34     | 四套契约/五套 schema/20+ host 模块共享 `memory.sqlite`                                     | A 保留四域并建所有权表；B 合并执行学习为经验证据子域                      |
| 错误 wire 码是否统一到 core                           | GOV-27     | 各协议/远端各持 code                                                                       | **已拍板 A**：核心类别 + 各协议投影（ADR-0017）                           |
| `@pico/pico-host` 是否改名/拆包                       | 本池不提议 | 211 exports，25 个 desktop 服务                                                            | 仅记录；除非后续证明有独立部署/版本边界                                   |

## 4. 任务详情

### GOV-01 门禁硬化：自引用、cycle、apps、死白名单

- **涉及**：`scripts/check-architecture-boundaries.mjs`、`tests/integration/engineering/architecture-boundaries.test.ts`、`tests/integration/engineering/source-layout-contract.test.ts`。
- **原则**：P7（可执行约束）、P4。
- **现状**：cycle 只解析相对 import，同包 `@pico/<pkg>` 自引用边不可见；`HANDWRITTEN_TIMEOUT_WHITELIST` 38 条中 22 条指向不存在的 `src/*`；`sourceArea` 保留 legacy 分支；apps 不在 `PACKAGE_DEPENDENCY_LAYERS`；`MODEL_PROCESS_ENTRYPOINTS` 含 legacy 路径。
- **理想态**：任何 workspace 说明符（含 `@pico/<pkg>` 自身）都能解析到源码；SCC 覆盖 apps/packages/src；每类允许边有显式规则；白名单只含存在且已核验的路径；死代码删除。
- **迁移方案**（总复杂度最低）：复用现有扫描器，增加 `resolveWorkspaceSpecifier(pkg, spec)`（读 package.json exports 的 `import` → `dist/x.js` 映射到 `src/x.ts`）；把 apps 加入层级表：`desktop-renderer`、`desktop-preload`、`desktop-main`、`mobile`。当前已知例外（`desktop → cli`、CLI→host 具体服务）先写入带任务 ID 的 `KNOWN_BOUNDARY_EXCEPTIONS`，使 CI 可绿但可见；例外只能通过对应任务移除。不新建检查框架。
- **行为基线**：`node scripts/check-architecture-boundaries.mjs` 当前输出 0 记录；`tests/integration/engineering/architecture-boundaries.test.ts`、`source-layout-contract.test.ts` 全绿。新增 fixture：同包自引用值循环、apps 反向依赖、白名单指向不存在文件，必须分别报错。
- **删除清单**：22 条 legacy `src/*` 白名单；`sourceArea` 的 legacy `src/*` 分支；`MODEL_PROCESS_ENTRYPOINTS` 中 legacy `src/*`；不再使用的 import 解析分支。
- **防回归**：每条新规则至少 1 个 fixture；白名单条目在启动时 `existsSync` 校验（不存在即失败）；输出中打印例外 owner 任务 ID。
- **风险/规模**：误报可能集中在动态 import/测试夹具；S。无产品决策。
- **依赖/并行**：无依赖；是 GOV-03/14/16/27 的前置。改门禁文件，独占 gate 串行组。

### GOV-02 core 纯原语基座

- **涉及**：`packages/core/src/{json,errors,backoff,text}.ts`（新）、`packages/core/src/index.ts`、`packages/core/package.json`、`docs/adr/0012-core-pure-primitives.md`、`tests/integration/engineering/core-primitives.test.ts`。
- **原则**：P1、P2、P3。
- **现状**：`core` 是唯一被所有层依赖且零依赖的包；但 `isRecord`/`errorMessage`/退避/截断等通用原语散落各包（D1/D2/D5）。storage 不能依赖 runtime，导致 deadline 在 storage 复制。
- **理想态**：core 提供一个**极小**的纯函数面（无 Node/DOM/第三方依赖）：json guards/转换、`errorMessage`/`isNodeCode`、`computeBackoffDelay`、`truncate`、`formatBytes`、`stableStringify`。不把业务策略放进 core。
- **迁移方案**：一次新增文件与导出，先不迁移调用方（迁移由 GOV-05/06/07/08 各自完成）。写 ADR-0012，明确“core 允许纯原语，禁止 I/O/产品配置”。不新建共享包，避免 lockfile/发布拓扑变化。
- **行为基线**：新增集成测试覆盖边界值（null/数组/Error/codePoint/代理对/退避封顶/抖动范围/键排序）。既有测试不受影响。
- **删除清单**：无（本任务只新增；删除在各迁移任务）。
- **防回归**：`scanCrossCuttingDefinitions` 后续（GOV-05）把这些名字加入 canonical 名单；core 包依赖必须保持为空（现有门禁 `workspace-package-reverse-dependency` 覆盖）。
- **风险/规模**：core 公开面增大的风险；用 ADR 与命名 `primitives` 限制范围。M。
- **依赖/并行**：无依赖；core-exports 串行组起点。阻塞 GOV-05/06/07/08/27/28/29。

### GOV-03 消除 2 个自引用值循环

- **涉及**：`packages/pico-host/src/atomic-memory-runtime.ts`、`session-permissions.ts`、`session-runtime.ts`、`packages/cli/src/session-args.ts`、`packages/runtime/src/runtime-run.ts`（动态自引用）。
- **原则**：P4、P7。
- **现状**：三处 host 文件从 `@pico/pico-host`（index）值导入 `resolvePicoPaths`/`sessionScopeKey`/`resolvePicoHome`，形成 7 模块环；`cli/session-args.ts` 从 `@pico/cli`（index）导入 `parseCliSessionArguments`，与 index 的 re-export 成环。`runtime-run.ts:1339` 用动态 `import("@pico/runtime/session-runtime-read-model")` 规避环。
- **理想态**：包内实现只从具体模块/相对路径导入；包 index 只服务外部消费者；值循环为 0。
- **迁移方案**：直接改说明符到具体模块；`runtime-run` 的动态 import 若只是规避环，改为静态相对导入（先跑 cycle 门禁确认）。不引入 lazy shim。
- **行为基线**：GOV-01 后的 cycle 门禁必须为 0；`tests/integration/engineering/architecture-boundaries.test.ts` 增加“自引用 index 导入即报错”fixture。
- **删除清单**：无文件删除；删除 index 自引用导入与动态规避。
- **防回归**：门禁规则 `package-index-self-import`（pico-host/cli/runtime 包内禁止从自身 index 值导入）。
- **风险/规模**：运行时初始化顺序可能变化；S。无产品决策。
- **依赖/并行**：依赖 GOV-01；gate 串行组。
- **状态**：✅ 已完成（2026-12-02，分支 `gov/w0-cycles`）。`cli/session-args`、
  `pico-host/session-permissions` 改为相对模块导入；runtime 三个实现（`agent-engine`/
  `cost-tracker`/`prompt-cache-prewarm`）去掉自身 index 值与 `runtime-run` 的动态自引用；
  `KNOWN_VALUE_CYCLE_EXCEPTIONS` 清零，新增门禁 `package-index-self-import`。

### GOV-04 统一 tsconfig 基座与严格度

- **涉及**：根 `tsconfig.json`/`tsconfig.build.json`/`tsconfig.tests.json`、`packages/*/tsconfig.json`、`apps/desktop/tsconfig.base.json` 与三套子配置。
- **原则**：P7。
- **现状**：`exactOptionalPropertyTypes` 只在 cli/pico-host 开启；`noUnusedLocals/Parameters` 在 pico-host/cli 未开；root 与 desktop 各有一套 base；无 project references。
- **理想态**：单一 `tsconfig.base.json`（strict、exactOptional、noUnused、noUnchecked、forceConsistent）；各包只声明 `lib/types/include/jsx`；desktop 三套 extends 同一 base；root 仅保留入口编译差异。
- **迁移方案**：先建立 base 并在 CI 记录错误清单；按包修复（优先 core/storage/runtime/protocol，再 host/cli，最后 desktop）。若错误量 >50，按包拆成后续提交，但 base 与开关一次落地，避免长期双标准。不启用 project references（改动大、收益低）。
- **行为基线**：`npm run typecheck`、`npm run desktop:typecheck`、`npm run mobile:typecheck` 全绿；错误清单归零。
- **删除清单**：各包重复 compilerOptions；desktop 的自定义 base 内容合并。
- **防回归**：新增 engineering 测试读取所有 tsconfig，断言关键严格开关一致；CI 已运行三套 typecheck。
- **风险/规模**：exactOptional/noUnused 会暴露既有问题；M（若 >50 错误拆分为每包 PR）。无产品决策。
- **依赖/并行**：无依赖；build 串行组。可与 GOV-02 并行（不同文件）。

### GOV-05 收敛 `isRecord`/`errorMessage`/`isNodeCode`

- **涉及**：全仓 73/36/11 个本地定义（D1）；`packages/core/src/{json,errors}.ts`（GOV-02 提供）；`scripts/check-architecture-boundaries.mjs`（把名字加入 canonical 名单）。
- **原则**：P1、P2、P6。
- **现状**：同一 `unknown → object` 判断有 73 份；错误转字符串 36 份；errno 判断 11 份（含 storage 6 份）。语义一致但可独立漂移。
- **理想态**：除 core 外无同名定义；调用方从 `@pico/core` 导入。语义不同的包装（`stringValue(value, fallback)`）不强行合并。
- **迁移方案**：按层提交：core/storage/runtime → pico-host → cli/desktop/mobile。每层替换定义与 import；`toJsonValue` 归入 core json（仅保持现有行为）。`requireString` 带长度上限的保留在 `runtime-host/protocol/codec`，storage 内部版本收敛到 `storage/sqlite/row-decoders`（见 GOV-11 可选）。
- **行为基线**：`tests/integration/engineering/architecture-boundaries.test.ts` 反例 fixture；相关域测试（storage/runtime/desktop/tui）全绿；typecheck。
- **删除清单**：所有本地 `function isRecord`/`errorMessage`/`isNodeCode`/`isOneOf` 定义（保留语义不同者）；对应本地 import。
- **防回归**：`CROSS_CUTTING_PRIMITIVES` 增加 `isRecord`、`errorMessage`、`isNodeCode`、`isOneOf`；canonical 文件白名单仅为 core；新定义在 CI 失败。
- **风险/规模**：触及文件多但机械；`errorMessage` 的 fallback 文案不同（如 `UNKNOWN_ERROR_MESSAGE`）需保留为包装。M。
- **依赖/并行**：依赖 GOV-02；helpers 组，可与 GOV-06 并行（文件不重叠）。
- **状态**：✅ 已完成（2026-11-30，分支 `gov/w1-helpers`）。删除 120 个本地定义（`isRecord` 73、`errorMessage` 36、`isNodeCode` 11），全仓调用方改为从 `@pico/core` 导入；语义不同的包装重命名保留（`providerFailureErrorMessage`、`externalImportErrorMessage`、`friendlyErrorMessage`、`isPlainRecord`）。`isOneOf` 无 core 实现，未纳入本次收敛。

### GOV-06 收敛格式化/截断/哈希工具

- **状态**：✅ 已完成（`gov/w1-format-hash`）。core `truncateCodePoints`/`formatBytes`/`stableStringify` 成为唯一实现；CLI 相对时间收敛到 `session-presentation.ts`；storage 新增私有 `hash.ts`（`sha256Hex`）替换 3 处本地副本；门禁 canonical 名单登记 `formatBytes`/`stableStringify`。
- **涉及**：`cli/tui/{image-attachments,system-actions,rewind-selector,session-presentation,rewind-presentation}.ts`、`desktop/workbar-panels/FilesWorkbarPanel.tsx`、`pico-host/{skill-catalog,web-tools}.ts`、`runtime/{context-evidence,trace,active-tool-result-working-set}.ts`、`pico-host/hooks/config.ts`、`hooks/trust/store.ts`、storage 三个 hash 实现。
- **原则**：P1、P2、P6。
- **现状**：D2 表；`formatRelativeTime` 在 CLI 同包重复；`sha256` 7 份；`stableStringify` 3 份；`truncate` 5 份且语义不同。
- **理想态**：core 提供 `truncateCodePoints`、`formatBytes`、`stableStringify`；CLI 相对时间只留一个；storage 私有 `hash.ts` 提供 `sha256Hex`。显示宽度/终端换行仍由 CLI 专属模块负责。
- **迁移方案**：先明确每个 `truncate` 的计数单位（code point vs width），只合并单位相同的；不同者改名（`truncateVisual`）避免伪统一。`formatBytes` 统一为 core 纯函数，UI 决定小数位。storage hash 合并后 pico-host 改由 storage 导入（host 已依赖 storage）。
- **行为基线**：CLI `tui-layout`/`terminal-markdown-model` 测试、desktop `FilesWorkbarPanel` 相关 UI 测试、storage blob/fork 测试。
- **删除清单**：本地 `truncate`/`formatBytes`/`formatRelativeTime`/`stableStringify` 副本；storage 三份 `sha256`。
- **防回归**：core 原语边界测试；`stableStringify` 键序/undefined 断言；门禁把 `formatBytes`/`stableStringify` 加入 canonical 名单（`truncate` 因宽度语义多版本，不加入全局禁令）。
- **风险/规模**：截断语义误合会改变 UI；S。无产品决策。
- **依赖/并行**：依赖 GOV-02；helpers 组。

### GOV-07 退避/重试计算统一

- **涉及**：`runtime/{provider-retry,agent-graph-service,agent-graph-supervisor-service}.ts`、`pico-host/{local-runtime-client,goal-continuation-coordinator,internal/headless-one-shot-runner}.ts`、`storage/{workspace-blob-gc,fork-operation-coordinator}.ts`、`runtime-host/client/connect-or-spawn.ts`、`remote-client/index.ts`、`remote-gateway/relay.ts`、`cli/tui/client-session-runtime.ts`、`desktop/{renderer/session-continuity,main/remote-management-service}.ts`。
- **原则**：P1、P2。
- **现状**：14 处公式；两处逐字重复（agent graph ×2；CLI/Desktop 250ms×2）；抖动/封顶/单位各写。
- **理想态**：core `computeBackoffDelay({attempt,baseMs,maxMs,jitter})`；各调用方显式参数；睡眠/取消仍由各层负责（Node/浏览器/AbortSignal 不同）。
- **迁移方案**：先合并逐字重复的两组（纯等价，风险最低）；再迁移 provider-retry 内部（保留 429/Retry-After 逻辑）；再迁移其余，保留原有 jitter 分布，不改变用户可感知时序。remote-relay/remote-client 如需要独立无依赖实现，可直接用 core（core 无 Node 依赖）。
- **行为基线**：`tests/integration/provider/provider-retry-current-errors.test.ts`、`network-retry-budget.test.ts`、`desktop-continuity-approval-race.test.ts`、`runtime/lifecycle-races.test.ts`。
- **删除清单**：重复公式；`headless-one-shot-runner` 的本地 `delay` 若等价改为 core；不删除 `provider-retry` 的错误分类。
- **防回归**：core backoff 单测（attempt 0/1/封顶/抖动上下界）；engineering 测试扫描禁止新增 `2 **` 退避字面量（baseline 例外逐条）。
- **风险/规模**：时序变化可能影响测试稳定性；S/M。无产品决策。
- **依赖/并行**：依赖 GOV-02；core-exports 串行（与 GOV-08 串行）。
- **状态**：✅ 已完成（2026-11-30，分支 `gov/w1-backoff`）。14 处公式全部改用 `@pico/core` 的
  `computeBackoffDelay`：逐字重复两组（agent-graph ×2、CLI/Desktop 250ms ×2）已合并；
  `provider-retry` 保留错误分类与 429/Retry-After 轮换，仅 `backoffDelays` 改用 core；
  `remote-client`/`remote-gateway` 显式声明 `@pico/core` 依赖（remote-client 经
  `@pico/core/backoff` 子路径避免移动端 bundle 引入 Node 内建）。各层保留自己的可取消 sleep
  与正/对称抖动分布；新增 `tests/integration/engineering/backoff-centralization.test.ts`
  扫描退避指数字面量（baseline 为空）。

### GOV-08 deadline/async 下沉 core

- **涉及**：`runtime/deadline.ts`、`storage/race-with-deadline.ts`、`storage/local-file-storage.ts`、`pico-host` 31 处、`desktop/main` 4 处、`remote-*`/`mobile` 手写定时器；`packages/core/src/async.ts`（新）。
- **原则**：P1、P4、P6。
- **现状**：canonical 在 runtime；storage 因层规则复制一份；外壳直接导入 runtime；白名单 38 条（22 死路径）保留手写 Promise+setTimeout。
- **理想态**：core 是唯一 async 原语（`waitForDelay`、`raceWithDeadline`、`raceWithDeadlineReject`、`scheduleDeadline`、未引用版本）；runtime 删除 `deadline.ts`；storage 删除 `race-with-deadline.ts`；所有 Node/浏览器/移动端可用。
- **迁移方案**：第一步在 core 实现并让 `runtime/deadline.ts` 暂时 re-export（**仅同一 PR 内**，迁移完成后删除，不长期保留）；批量替换 import（优先脚本辅助 AST，但最终人工核对）；storage 改相对/core；desktop/remote/mobile 评估是否直接使用（mobile 已不依赖 Node）。逐步缩小 timeout 白名单到真正的平台传输定时器。
- **行为基线**：`tests/integration/runtime/lifecycle-races.test.ts`、`storage/local-file-storage.test.ts`、`storage/write-recovery-arbitration.test.ts`、`desktop/desktop-main-bundle-startup.test.ts`（确保 desktop 不因导入 core 改变 bundling）。
- **删除清单**：`runtime/src/deadline.ts`（迁移后）、`storage/race-with-deadline.ts`、`HANDWRITTEN_TIMEOUT_WHITELIST` 中可迁移条目与全部 22 条死路径、本地 `delay/sleep` 等价实现。
- **防回归**：`CANONICAL_PRIMITIVE_FILE` 改为 `packages/core/src/async.ts`；`scanHandwrittenTimeoutPrimitives` 白名单逐条存在校验；core async 单测（超时/清理/abort）。
- **风险/规模**：storage 不能依赖 runtime，但 core 可以；需确认 core 的定时器在 Electron sandbox/renderer 的行为（`scheduleUnrefDeadline` 是 Node 专属，不迁 core 或保留 runtime-host）。M。
- **依赖/并行**：依赖 GOV-02；core-exports 串行（GOV-07 之后）。与 GOV-05/06 可并行但会改大量 import，建议单独 PR。
- **状态**：✅ 已完成（2026-11-30，分支 `gov/w1-deadline`）。`@pico/core/async` 成为唯一跨平台
  async 原语（`waitForDelay`、`waitForAbortableDelay`、`scheduleDeadline`、`raceWithDeadline`、
  `raceWithDeadlineReject`）；Node 专属 `scheduleUnrefDeadline` 留在
  `@pico/runtime-host/deadline`。`runtime/src/deadline.ts`、`storage/src/race-with-deadline.ts`
  已删除，全部调用方改用 core（storage/remote-gateway/cli/desktop-main 直连 core）；
  `HANDWRITTEN_TIMEOUT_WHITELIST` 迁移完成条目全部移除，canonical 名单指向 core async；
  `tests/integration/engineering/core-primitives.test.ts` 覆盖超时/取消/abort。

### GOV-09 原子写 phase 1：storage sync + Desktop 偏好

- **状态**：✅ 已完成（`gov/w1-atomic-write`）。`storage/atomic-json.ts` 新增 sync commit（与 async 同临时名/重试/清理/fsync/mode），`local-file-storage` 与 Desktop `preferences/window-state` 的 temp+rename 删除，`WINDOWS_RENAME_RETRY_DELAYS_MS` 收敛为 canonical 重试；新增 rename 前后失败注入与清理断言。

- **涉及**：`packages/storage/src/atomic-json.ts`、`local-file-storage.ts`、`apps/desktop/src/main/preferences.ts`、`window-state.ts`。
- **原则**：P1、P2。
- **现状**：async `writeJsonAtomic` 已是 canonical（12 调用方）；sync 版本另写在 `local-file-storage`；Desktop 两个偏好文件自写 temp+rename，无 fsync/mode/quarantine 统一语义。
- **理想态**：`atomic-json.ts` 同时提供 async/sync commit，支持 `durability`/`mode`/临时名策略；Desktop 与 local-file-storage 只调用它。
- **迁移方案**：在 canonical 模块增加 sync 实现（复用同一临时名/重试/清理逻辑），`local-file-storage.writeFileAtomicSync` 委托；Desktop 两个文件改为调用 storage（desktop 已依赖 `@pico/storage`）。不改 `secure-file`/workspace 策略层（GOV-10）。
- **行为基线**：`tests/integration/storage/local-file-storage.test.ts`、`write-recovery-arbitration.test.ts`、`tests/integration/desktop/desktop-browser-url-store.test.ts`、`desktop-config-revision-token.test.ts`。
- **删除清单**：Desktop 两处 temp+rename；`local-file-storage` 的重复临时名/清理代码；重复 `WINDOWS_RENAME_RETRY_DELAYS_MS`。
- **防回归**：新增失败注入（rename 前后抛错）测试；断言目录 fsync/清理；Windows 专项保留。
- **风险/规模**：fsync/Windows 语义高风险；M。无产品决策。
- **依赖/并行**：无前置；storage 组串行（GOV-09→10→11）。

### GOV-10 原子写 phase 2：secure/workspace 策略层

- **状态**：✅ 已完成（`gov/w1-policy-layer`）。canonical 新增 `commitAtomicFile`（beforeRename/publish/afterRename/discard 注入）；`secure-file` 内部委托 `writeFileAtomic`；`atomic-workspace-file` 保留路径/审批/元数据逻辑、发布只调用一次 `commitAtomicFile`；Windows DACL/备份作为 publish/discard 策略注入；新增策略层结构断言与 commit 现场语义测试。

- **涉及**：`storage/src/secure-file.ts`、`pico-host/src/atomic-workspace-file.ts`、`windows-atomic-file.ts`、`edit-file-tool.ts`、`file-worker-tool.ts`。
- **原则**：P1、P2。
- **现状**：`secure-file` 与 `atomic-workspace-file` 各自负责权限/ACL/元数据，但底层 commit 重复；Windows 分支与 POSIX 分叉。
- **理想态**：策略层只负责“允许写哪里、需要什么权限/DACL/元数据探针”，commit 统一调用 GOV-09 的底层原语；Windows 作为 commit 策略注入，不复制整个写序列。
- **迁移方案**：先给底层原语加 `beforeRename`/`afterRename`/`ownership`/`metadataProbe` 钩子（只暴露必要点）；`atomic-workspace-file` 保留 1,221 行的路径/审批逻辑，仅替换内部 commit；`secure-file` 保持公开 API，内部委托。禁止改变文件内容/审批快照语义。
- **行为基线**：`tests/integration/storage/{local-file-storage,rewind-atomic-contract}.test.ts`、`tests/integration/desktop/{desktop-artifact-delivery,desktop-input-artifacts}.test.ts`、`tests/integration/windows/*`（Windows CI）。
- **删除清单**：重复 temp/rename/备份序列；重复重试常量；`windows-atomic-file` 中与底层重复的清理逻辑。
- **防回归**：保留现有 Windows/ACL 专项；新增“策略层只调用一次 commit”的结构断言（AST/单元）。
- **风险/规模**：安全边界高风险；M。无产品决策。
- **依赖/并行**：依赖 GOV-09；storage 组串行。

### GOV-11 版本化 JSON 配置 Store primitive

- **状态**：✅ 已完成（`gov/w1-versioned-store`）。新增 `storage/versioned-json-store.ts`（read/write/update/quarantine + 可配置 decode/empty/encode/revision/onInvalid/mode）；Desktop 偏好、workspace trust、hook/plugin trust、用户 MCP 全部迁移；remote-gateway 保留 DACL/权限包装、底层 commit 统一 canonical；user-config 保留 revision/CAS 与 Windows 逐次重试，仅复用 canonical 目录 fsync；新增 primitive 冲突/quarantine/原子性测试与 Store 结构门禁。

- **涉及**：`packages/storage/src/atomic-json.ts` 或新增 `versioned-json-store.ts`；`pico-host/src/input/user-config-store.ts`、`user-mcp-config-store.ts`、`hooks/trust/store.ts`、`plugins/plugin-trust.ts`；`storage/workspace-trust-store.ts`；`apps/desktop/src/main/{preferences,window-state}.ts`；`remote-gateway/{state,relay-config}.ts`。
- **原则**：P1、P2。
- **现状**：8 个 Store（D9，2,695 行）各自实现版本、解析、锁、revision、原子写；Desktop 两文件已完成 GOV-09 的底层替换。
- **理想态**：一个 `VersionedJsonStore<T>`：`read(decoder)`、`write(value)`、`update(mutator, {expectedRevision})`、`quarantine`；Store 只提供 schema/迁移/业务校验。锁与 revision 语义可配置。
- **迁移方案**：先迁移 Desktop（已用底层）、workspace trust、MCP、hook/plugin trust；最后 user-config（保留其 revision/CAS 与 Windows 重试；只把通用部分下沉）。remote-gateway 两个文件有独特敏感权限/绑定语义，可保留包装，但底层 commit 统一。
- **行为基线**：D9 列出的 provider/mcp/desktop/storage 测试；新增并发写/冲突/损坏 quarantine 测试。
- **删除清单**：重复 temp+rename/chmod/JSON 解析/空文件处理；重复版本常量（保留业务版本值）。
- **防回归**：primitive 的冲突/迁移/原子性测试；engineering 测试禁止在 Store 内出现自写 `rename(`（白名单仅 primitive）。
- **风险/规模**：user-config 并发与 Windows 高风险；M。无产品决策。
- **依赖/并行**：依赖 GOV-09；storage 组串行。GOV-18 可并行（不同文件）。

### GOV-12 Media 引用 `registeredMedia` 收敛

- **涉及**：`apps/desktop/src/renderer/conversation/MarkdownText.tsx`、`apps/mobile/src/markdown.ts`、`packages/protocol/src/media.ts`、`packages/core/src/media.ts`。
- **原则**：P1、P6。
- **现状**：`registeredMedia` 两份逐字相同；`referencedMediaIds` 两种实现；`pico://artifact/`、scheme、`file://` 规则若漂移会导致安全差异。
- **理想态**：`protocol/media.ts` 导出唯一 `registeredMedia`；两端 `referencedMediaIds` 只遍历各自解析结果并调用它。Markdown 块模型统一留待决策（不在本任务强行合并）。
- **迁移方案**：把纯函数移到 protocol（依赖 core media，无新依赖），Desktop/Mobile 删除本地定义并 import；`referencedMediaIds` 暂保留各自实现，但强制走统一匹配。新增“未注册 scheme 永不返回引用”的共享测试。
- **行为基线**：`tests/integration/desktop/{desktop-markdown-policy,desktop-chat-media,desktop-media-delivery}.test.ts`、`tests/integration/provider/media-artifact-references.test.ts`；mobile 无专用测试，至少跑 `npm run mobile:typecheck` 与 `check:mobile-boundaries`。
- **删除清单**：两份 `registeredMedia`；重复 `pico://`/scheme 判断。
- **防回归**：protocol 纯函数测试；mobile boundary 仍禁止 Node；Desktop 测试断言未注册链接保持惰性。
- **风险/规模**：低；S。无产品决策。
- **依赖/并行**：依赖 GOV-02（只需 core 不新增依赖）；media 组，可与 GOV-13 并行。
- **状态**：✅ 已完成（分支 `gov/w1-media`）。`registeredMedia`（含 `pico://artifact/` 精确身份匹配与 scheme 拒绝规则）移入 `packages/protocol/src/media.ts`，Desktop/Mobile 删除本地实现并分别从 `@pico/protocol`、`@pico/protocol/mobile` 导入；两端 `referencedMediaIds` 保留各自遍历，但统一调用共享匹配；新增 `tests/integration/engineering/protocol-media-references.test.ts` 锁定“未登记 scheme 永不返回引用”且两端不得重建本地实现。

### GOV-13 Transcript 入口类型单一来源

- **涉及**：`packages/core/src/transcript-entry-contract.ts`、`packages/transcript-replica/src/transcript-event-store.ts`、`packages/cli/src/tui/{session-hydration,transcript-item-hydration,client-repl}.tsx`、`packages/transcript-replica/src/transcript-tool-result-hydration.ts`。
- **原则**：P1、P2。
- **现状**：host 重新声明 `TranscriptToolCallStatus` 与 `TranscriptEntryData`（2,046 行文件内），只有 `goal` 分支引用 core；两侧可独立漂移，durable 校验与 UI 渲染可能不一致。
- **理想态**：core 的 `TranscriptEntryData` 是唯一语义 union；host 如需 UI-only 事件，显式 `Exclude/Extend` 且不写入 durable ledger；删除重复 status。
- **迁移方案**：先比对 core 与 host 分支差异（当前 core 似乎包含全部；确认 `logo` 等），让 host `import type`；若 host 有 core 缺失的 UI-only kind，在 host 定义 `UiTranscriptEntry = CoreEntry | {kind:"..."}`，并让 `TranscriptRenderIdentity` 只扩展身份。不改变 projection 逻辑。
- **行为基线**：`tests/integration/tui/tui-transcript.test.ts`、`desktop/desktop-conversation-surface.test.ts`、`desktop/desktop-conversation-pagination.test.ts`、`runtime/durable-transcript-state.test.ts`、`engineering/durable-transcript-contract.test.ts`。
- **删除清单**：host 重复 `TranscriptToolCallStatus`/`TranscriptEntryData`；对应 import。
- **防回归**：类型测试断言 core kind 集合与 durable 事件白名单；`tests/integration/engineering/durable-transcript-contract.test.ts` 增加 UI-only 事件必须被拒绝。
- **风险/规模**：联合类型合并可能触发大量编译错误；M。无产品决策。
- **依赖/并行**：无前置；transcript 组，与 GOV-12 并行。
- **状态**：✅ 已完成（分支 `gov/w1-transcript`）。删除 host 重复 `TranscriptEntryData`/`TranscriptToolCallStatus`、`assertDurableTranscriptEvent` 转发 shim，以及 6 个重复入口/子代理校验辅助函数（host 直接复用 core `assertTranscriptEntryData`/`assertTranscriptSubagentActivity`）；CLI `ToolCardStatus` 收敛为 core `TranscriptToolCallStatus`；durable 白名单改为单一类型清单派生；新增 core kind 集合、durable 白名单与“host 不得再导出权威类型”的类型/集成门禁。

### GOV-14 公开导出裁剪 + 导出预算测试

- **涉及**：`packages/*/package.json` exports、`packages/*/src/index.ts`、`packages/cli/src/index.ts`、`packages/pico-host/src/index.ts`、engineering 测试。
- **原则**：P3、P6。
- **现状**：pico-host 211 exports（35 无外部消费者，含 tests/scripts/src）、cli 88（43）、runtime 123（4）、core 55（4）、storage 26（1）；大量 `export *`。
- **理想态**：每个包有明确公开入口（按域，而非每个文件）；无消费者的 subpath 删除；内部模块仅相对导入；公开面有预算（数量上限/新增需说明）。
- **迁移方案**：按包逐个生成“外部消费者”清单（含 tests/scripts/src），删除零消费者 export 条目；对仍有消费者的入口合并为域入口（如 `runtime/agent-graph`），但**不做**大规模深路径合并（避免一次改数百 import）。`provider/*`、`plugins/*`、`input/*` 通配先确认插件/测试用法，保留或显式列出。先做 pico-host/cli 两个最大项，再 runtime/core/storage。
- **行为基线**：`npm run typecheck` + `npm run build:packages`；623 个测试中至少编译型测试全绿；`check:architecture` 通过。新增 export budget 测试读取 package.json 断言上限。
- **删除清单**：35+43+4+4+1 个 export 条目；对应无用文件若完全无引用则删除（先确认无动态 import/字符串路径）。
- **防回归**：`tests/integration/engineering/export-surface.test.ts`：数量上限、每条 export 至少一个消费者（tests 计入）、新增需在 allowlist 中带理由。
- **风险/规模**：误删根发行/打包/动态引用；先 `rg` 全部说明符与字符串，再删除。M。无产品决策。
- **依赖/并行**：依赖 GOV-01（自引用解析）与 GOV-16（命令契约移动会改 CLI exports）；package-exports 串行（按包）。
- **状态**：✅ 已完成（分支 `gov/w2-export-prune`）。按外部消费者（src/apps/tests/scripts，先 `rg` 全部说明符确认无动态拼接）裁剪 5 包：pico-host 211→151（本次删除 55 条：32 条零消费者 + 22 条仅包内自引用 + `file-index`；`glob-tool`/`runtime-web-search` 因跨 dist/src 名义类型不能混用而保留；`process-sandbox/backend` 因无依赖的打包校验夹具保留为窄入口）、runtime 122→110（删除 14 条并新增 `agent-graph` 域入口 1 条；`agent-graph-*` 8 个合并）、core 60→56、storage 26→27（删除 `atomic-memory-schema`；main 并行新增 `pico-paths`/`session-resolver`）、cli 88→27（删除 39 条：38 条零消费者 + `keybindings-schema` 内部 shim；其余 22 条随 GOV-16 2A 迁出）。包内可安全迁移的自引用改为相对导入；`provider/*`、`input/*`、`plugins/*` 经插件/测试确认保留并写入 allowlist。新增 `tests/integration/engineering/export-surface.test.ts` 与 `export-surface.baseline.json`，覆盖 5 包（数量上限、每条 export 至少一个外部消费者、新增/通配需 allowlist 理由）。
- **GOV-15 消费者清单**（rebase 前的导入方文件数，含 barrel 再导出；GOV-15 执行时用 `rg` 复核）：`cli/session-resolver` 10、`cli/tui/commands/automation-commands` 2、`pico-host/agent-output-tool` 9、`goal-tools` 4、`plan-tools` 4、`session-task-tools` 3、`configured-subagent-output-store` 5、`configured-subagent-output-tool` 3、`mcp-client-types` 17、`product-skill-catalog` 6、`product-tool-registry` 51、`product-approval-diff` 1、`runtime/runtime-compaction-checkpoint` 18、`storage/session-summary` 4。

### GOV-15 删除 `@deprecated` 适配器

- **涉及**：32 个含 `@deprecated` 的文件，重点：
  `cli/src/session-resolver.ts`、`cli/src/tui/commands/automation-commands.ts`、
  `pico-host/src/{agent-output-tool,goal-tools,plan-tools,session-task-tools,configured-subagent-output-store,configured-subagent-output-tool}.ts`、
  `pico-host/src/{mcp-client-types,product-skill-catalog,product-tool-registry,product-approval-diff}.ts`、
  `runtime/src/runtime-compaction-checkpoint.ts`、`storage/src/session-summary.ts`。
- **原则**：P6。
- **现状**：迁移后保留的薄适配器/重导出，部分只做类型别名或日志注入；`@deprecated` 注释指向“已迁至”的目标。
- **理想态**：调用方直接指向权威实现；适配器删除；仅保留字段级弃用说明（不是模块）。
- **迁移方案**：逐条读取注释中的目标，核对调用方；优先删除纯 re-export（`cli/session-resolver` 等）；对仍提供日志/策略注入的适配器（如 `cost-tracker`、`owner-lease`）不删除，改为在组合根注入（若调用方少）。批量删除前先跑 GOV-14 的消费者清单。
- **行为基线**：typecheck + 对应域集成测试；删除后 `rg '@deprecated'` 只剩字段级说明。
- **删除清单**：纯适配器文件与对应 exports；`LegacyAgentOutputTool` 等 `Legacy*` 类。
- **防回归**：engineering 测试禁止新增 `@deprecated` 模块级导出（字段级白名单）。
- **风险/规模**：部分适配器承担日志装配，删除会改变行为；S/M。无产品决策。
- **依赖/并行**：依赖 GOV-14（消费者清单）；package-exports 串行。
- **状态**：✅ 已完成（`gov/w2-deprecated`）。按 GOV-14 消费者清单复核后迁移现状：删除 14 个纯适配器模块（`agent-output-tool`、`goal-tools`、`plan-tools`、`request-sandbox-boundary-tool`、`session-task-tools`、`configured-subagent-output-{store,tool}`、`product-{approval-diff,skill-catalog,todo-store,tool-registry,prompt-cache-prewarm,desktop-subagent-settings-service}`、`schedule-task-tool`），调用方直指 `@pico/runtime/*`、`@pico/core/*`、`@pico/pico-host/{skill-catalog,tool-registry,workspace-todo-store,mcp-config}`；日志/诊断/授权注入移至 `default-registry`、`agent-runtime`、`desktop-runtime-service` 组合根。同步删除 `mcp-client-types`/`credential-vault`/`provider/factory`/`runtime-compaction-checkpoint`/storage `session-resolver`/`session-summary`/`cli/main` 的模块级再导出，共清理 29 个代码文件中的 34 条 `@deprecated`；现 `rg '@deprecated'` 仅剩 3 条成员级说明（compaction disposition 字段与两处实现方法）。新增 `tests/integration/engineering/deprecated-module-exports.test.ts` 禁止模块级 `@deprecated`，并更新 `export-surface.baseline.json`（pico-host 151→140）。

### GOV-16 命令契约中立化，消除 desktop→cli

- **涉及**：`packages/cli/src/{command-contracts,command-registry,command-availability,client-commands,builtin-commands,*-commands}.ts`、`packages/protocol/src/`、`apps/desktop/src/{main/command-service,preload/command-contract,renderer/conversation/*,shared/command-policy}.ts`、`packages/cli/package.json`、`apps/desktop/package.json`、ADR。
- **原则**：P4、P6。
- **现状**：Desktop 值导入 `@pico/cli/client-commands`，且 `client-commands` 值导入 `cli/tui/commands/automation-commands.js`；契约类型也在 CLI。命令实现 UI-free，但归属错误。
- **理想态（推荐方案 B）**：纯契约（`SlashCommand`、`LocalCommandResult`、`CommandSuggestion`、`CommandAvailability`、`PARAMS/RESULT` 类型）移入 `protocol/commands`（或 core 若纯）；命令执行实现暂时保留 CLI，但由 protocol 契约约束；Desktop 只依赖 protocol，不再依赖 CLI。若实现也要中台化，新建 `@pico/commands`（方案 A），但会改 lockfile/发布拓扑，需决策。
- **迁移方案 B（总复杂度最低）**：移动 contracts/availability 纯模块到 protocol；CLI 内部改为从 protocol 导入并 re-export（仅同一 PR，最终删除 CLI 重复入口）；Desktop 改说明符；`client-commands` 的 TUI 目录依赖改为从 `cli/commands/automation-services.ts` 提取（或把该文件移出 tui 目录），消除“main → tui”路径。写 ADR 记录“Desktop 与 CLI 共享命令执行，但方向为 desktop → protocol ← cli”。
- **行为基线**：`tests/integration/desktop/{desktop-preload-bridge,desktop-page-composition,desktop-navigation-contract}.test.ts`、`tests/integration/tui/{tui-client-commands,cli-entry-dispatch,tui-client-command-host}.test.ts`、`desktop:typecheck`。
- **删除清单**：desktop 对 `@pico/cli/*` 的 import；CLI 重复契约入口；`client-commands` 对 `./tui/*` 的值依赖。
- **防回归**：GOV-01 的 apps 层规则：renderer/preload/main 禁止 `@pico/cli`（除非 ADR 例外）；protocol 命令契约的 schema/类型测试。
- **风险/规模**：命令行为面广，需逐命令回归；M。**待确认**：方案 A 新包 vs 方案 B 契约进 protocol。
- **依赖/并行**：依赖 GOV-01；package-exports 串行（改 cli/protocol/desktop 三个 manifest）。

### GOV-17 CLI↔host 边界决策与 allowlist

- **涉及**：`packages/cli/src/**` 41 条 `@pico/pico-host/*` 声明；`packages/pico-host/src/{transcript-event-store,transcript-tool-result-hydration,file-history,file-history-runtime,pico-paths,session-resolver}.ts`；`packages/transcript-replica/src/replica.ts`；`scripts/check-architecture-boundaries.mjs`；`tests/integration/engineering/architecture-invariants.test.ts`。
- **原则**：P4、P7。
- **现状**：CLI 直接使用 host 纯类型/纯函数与 `FileIndex`；`ARCHITECTURE §2.1` 说“经 LocalRuntimeClient”；D14 只拦截引擎装配面。
- **理想态**：先决策，再让门禁与叙述一致：
  - 方案 A（严格瘦客户端）：CLI 只用 protocol/transcript-replica/core + `LocalRuntimeClient`；投影函数迁 `transcript-replica`；`FileIndex` 改为 daemon RPC 或 CLI 本地 _明确标注_ 的只读索引。
  - 方案 B（允许只读纯能力）：CLI 可导入 host 的**无状态纯函数/类型**白名单；不允许服务类/文件系统服务；门禁 allowlist 逐项列出。
- **迁移方案**：先写 ADR 与 allowlist 分类表（类型/纯函数/服务/连接）；按类别迁移。纯投影优先迁到 `transcript-replica`（客户端副本包的本职）；`FileIndex` 若保留，移到 `cli/src/file-index.ts` 或 protocol 纯接口，不留在 host。
- **行为基线**：`tests/integration/tui/*`（transcript、session、rewind、approval）、`tests/integration/desktop/desktop-conversation-surface.test.ts`；`architecture-invariants.test.ts` D14 扩展为“CLI 不得导入 host 服务类”。
- **删除清单**：CLI 对 host 服务的值导入；host 中仅为 CLI 存在的 re-export；`transcript-strip` 双份投影（若迁包）。
- **防回归**：CLI→host 分层规则 + 分类 allowlist；新增导入必须更新 allowlist 并说明类别。
- **风险/规模**：影响 TUI 全部交互路径；M。**已决策：A 瘦客户端**（ADR-0016）。实现：投影/hydration/事件状态机迁 `@pico/transcript-replica`；`pico-paths`/`session-resolver` 迁 `@pico/storage`；`FileIndex` 迁 `packages/cli/src/file-index.ts`（本地只读、明确标注）；信任门语义在 storage、披露文案在 core；keybindings 经 `config.get` RPC；审批仅经 `approval.respond`。D14 增加 `CLI_HOST_IMPORT_ALLOWLIST`（connection/types，服务类为空）。
- **依赖/并行**：依赖 GOV-01；boundary 组，可与 GOV-16 并行（改文件不重叠）。

### GOV-18 storage 内容语义下沉

- **涉及**：`packages/storage/src/sqlite/markdown-inline-media.ts`、`sqlite-session-workbar-repository.ts`（artifact 发布部分）、`sqlite-runtime-event-store.ts`（调用点）、`packages/storage/package.json`（marked）、`packages/core/src/media.ts`、`packages/pico-host` artifact 发布。
- **原则**：P3、P4。
- **现状**：storage 用 `marked` 解析 Markdown，并直接发布 workbar artifact 快照；持久化层吸收内容/UI 语义与 UI 状态命名。
- **理想态**：Markdown→媒体引用由 core/runtime 纯函数完成；storage 只接收结构化 `RuntimeMediaReference` 并持久化；artifact 发布归 host（pico-host）；storage 删除 `marked` 依赖。
- **迁移方案**：把 `projectInlineMessageMedia` 的解析拆为纯函数（core/media 或 runtime），storage 调用方在写入前运行；`publishArtifactSnapshotLocked` 保留在 workbar repository 但由 host 服务调用；Schema/事务不变。若解析必须在事务内完成，保持函数注入而非直接依赖 marked。
- **行为基线**：`tests/integration/storage/{sqlite-runtime-event-store,sqlite-transcript-continuity-store}.test.ts`、`desktop/{desktop-chat-media,desktop-media-delivery}.test.ts`、`provider/media-artifact-references.test.ts`。
- **删除清单**：storage 的 `marked` 依赖与解析实现；storage 对 artifact 发布策略的直接调用（若可移）。
- **防回归**：storage 包 import 白名单（禁止 `marked`/UI 模块）；media 引用测试。
- **风险/规模**：事务内解析/失败语义；M。无产品决策。
- **依赖/并行**：依赖 GOV-12（统一 media 匹配）；storage 组可并行（不同文件）。

### GOV-19 工作区身份/路径命名收敛

- **状态**：✅ 已完成（`gov/w2-workspace-identity`）。host 异步版改名 `resolveWorkspaceTopLevel`（含 `WorkspaceRuntimeService` 方法）并迁移全部调用；Desktop `normalizeWorkspacePath` 删除，SQLite 列键改用 storage `canonicalizeWorkspacePath`（补 NFC）；`sessionEntryKey` 适配删除，调用方直接使用 `canonicalSessionEntryKey`；新增 engineering 结构门禁 + identity golden 测试。
- **涉及**：`storage/src/workspace-path.ts`、`pico-host/src/workspace-registry.ts`、`desktop-conversation-state.ts`、`session-manager-state.ts`、`apps/desktop/src/renderer/workspace-session.ts`。
- **原则**：P1、P5。
- **现状**：两个同名 `canonicalizeWorkspacePath`（同步 canonical vs 异步 git top-level）；Desktop `normalizeWorkspacePath` 第三种；`sessionEntryKey` 已 `@deprecated`。
- **理想态**：一个 canonical identity（storage）；异步 git 顶层函数改名并明确输出；路由显示名不冒充身份；删除 deprecated session key 适配。
- **迁移方案**：把 host 异步版改名 `resolveWorkspaceTopLevel`（或 `resolveRegisteredWorkspacePath`）并更新 4 处调用；Desktop 若仅显示/路由，改名 `normalizeRoutePath`，若需身份则用 canonical；删除 `sessionEntryKey`，调用方改 `canonicalSessionEntryKey`。
- **行为基线**：`runtime/daemon-stale-workspace.test.ts`、`runtime/pico-local-path-retirement.test.ts`、`desktop/desktop-navigation-contract.test.ts`、`storage/local-file-storage.test.ts`。
- **删除清单**：同名异步导出；`@deprecated sessionEntryKey`；Desktop 本地身份逻辑（若重复）。
- **防回归**：engineering 测试断言全仓只有一个 `canonicalizeWorkspacePath` 定义；golden 测试覆盖 Windows 大小写/realpath/NFC。
- **风险/规模**：路径比较错误会导致 workspace 误判；S。无产品决策。
- **依赖/并行**：无；boundary 组。

### GOV-20 Renderer store phase A：pending-send/文件/Provider

- **状态**：✅ 已完成（`gov/w3-store-phase-a`）。`runtime.ts` 4,756→4,120 行，仅保留组合层；
  pending-send/文件草稿移入 `usePendingSendActions.ts`，Provider/config 移入
  `useProviderActions.ts`（纯状态机 `provider-config-state.ts`），共用 `RuntimePorts`
  （`runtime-ports.ts`）与错误文案（`runtime-errors.ts`）。`RuntimeStore` 对外字段不变；
  新增 provider 状态机测试与 runtime.ts 行数预算测试；七套行为基线保持通过。
- **涉及**：`apps/desktop/src/renderer/runtime.ts`、`pending-send.ts`、`conversation/useFileDraft.ts`、`usePersistentDraft.ts`、`file-upload.ts`、`provider-*.ts`、`runtime-context.tsx`。
- **原则**：P5、P3。
- **现状**：4,749 行单 hook，44 个 hooks；pending-send 读取 localStorage、文件草稿、Provider 配置加载/重试、错误消息全部内联；模块级草稿 Map 在 store 外。
- **理想态**：每域一个 `useXxxActions`/reducer，接收稳定的 `RuntimePorts`（request、notify、dataRef）；`runtime.ts` 只组合；UI 从 context 取域切片。
- **迁移方案**：先抽**最独立**的 pending-send/文件草稿（已存在 `pending-send.ts` 模块），再抽 provider/config（有 `provider-retry.ts`、`provider-connection.ts`）。纯函数/状态机先移出并加测试；hook 只保留 React 绑定。保持 `RuntimeStore` 对外字段不变，内部由组合实现，避免一次性改 17 个消费方。
- **行为基线**：`desktop/{desktop-pending-send,desktop-pending-send-renderer,desktop-persistent-draft,desktop-file-upload,desktop-global-provider-settings,desktop-config-revision-token,desktop-live-subscription}.test.ts`。
- **删除清单**：runtime.ts 中对应状态/动作；模块级草稿 Map（若迁移到 store 域）；重复 `errorMessage`（GOV-05）。
- **防回归**：域 hook 的纯状态机测试；`runtime.ts` 行数预算测试（如 ≤3,500，逐步下降）；desktop typecheck。
- **风险/规模**：React 状态时序/竞态；M。无产品决策。
- **依赖/并行**：无前置；renderer-store 串行（20→21→22）。

### GOV-21 Renderer store phase B：会话/消息/事件

- **状态**：✅ 已完成（`gov/w3-store-phase-b`）。`runtime.ts` 4,120→3,074 行；
  subscription fold 移入纯函数 `runtime-notification.ts`，事件订阅/幂等/防抖水合移入
  `useConversationStream.ts`；工作区/会话/运行加载与 replica 投影移入
  `useSessionCatalog.ts`；bootstrap/监督器/焦点刷新移入 `useRuntimeConnection.ts`；
  `invoke`/`RuntimeInvocationError` 收敛到 `runtime-request.ts`，能力串收敛到
  `runtime-capabilities.ts`。`seenEventIdsRef` 幂等与“断线不取消任务”语义保持；
  新增 fold 表驱动测试与行数预算下降（≤3,150）。
- **涉及**：`runtime.ts`、`session-continuity.ts`、`conversation-load-tracker.ts`、`timeline.ts`、`app/event` 订阅处理、`workspace-session.ts`。
- **原则**：P5、P3。
- **现状**：连接相位、工作区加载代数、subscription 事件 fold、会话/运行/时间线/审批/prompt 更新全部在单 hook；`ConversationLoadTracker`、usage tracker 等多个代数 ref 并存。
- **理想态**：`RuntimeConnection`（连接/重连展示）、`SessionCatalog`（workspace/session/run 加载）、`ConversationStream`（subscription frame fold）三个域；代数护栏归各自域；`AppData` 仍由组合层汇总。
- **迁移方案**：先抽纯 fold 函数（subscription frame → AppData patch）并覆盖现有事件序列测试；再抽 hook。保持事件幂等（`seenEventIdsRef`）与“断线不取消任务”语义。不要改协议/daemon。
- **行为基线**：`desktop/{desktop-live-subscription,desktop-conversation-pagination,desktop-continuity-approval-race,desktop-session-continuity,desktop-health-page}.test.ts`、`runtime/runtime-client-replay.test.ts`。
- **删除清单**：runtime.ts 中会话/事件 fold；重复代数 ref；`ConversationLoadTracker` 若被域内替代。
- **防回归**：fold 纯函数表驱动测试（乱序/重复/断线/恢复）；`runtime.ts` 行数预算继续下降。
- **风险/规模**：竞态与订阅语义高风险；M。无产品决策。
- **依赖/并行**：依赖 GOV-20；renderer-store 串行。

### GOV-22 Renderer store phase C：记忆/经验/用量

- **状态**：✅ 已完成（`gov/w3-store-phase-c`）。`runtime.ts` 3,074→2,242 行；记忆
  列表/分页/冲突/设置加载移入 `useMemoryActions.ts`，任务经验查询/审核/反馈与经验使用
  记录移入 `useExperienceActions.ts`，用量查询移入 `useUsageActions.ts`；纯合并/版本
  选择器收敛到 `memory-selectors.ts`。`RuntimeActions` 通过 domain 接口组合，对外字段
  不变；新增选择器测试与行数预算下降（≤2,300）。
- **涉及**：`runtime.ts`、`useTaskExperience.ts`、`useExperienceLedger.ts`、`memory-scope.ts`、`usage/`、`TaskExperiencePanel.tsx`、`MemoryPage.tsx`。
- **原则**：P5、P3。
- **现状**：记忆/经验/用量加载、revision、反馈、分页与错误处理在 store 内；面板组件另持本地状态；近期经验采集治理已改变后台续跑语义，UI 仍需跟随。
- **理想态**：`MemoryActions`、`ExperienceActions`、`UsageActions` 三个域；面板只做展示/局部交互；revision/失效由域管理。
- **迁移方案**：先抽纯选择器/加载器（可测），再抽 hooks；复用现有 `memory.*`/`memory.experience.*` RPC。不要改后台采集策略（已治理）。
- **行为基线**：`memory/{desktop-memory-*,desktop-experience-*,desktop-execution-learning}`、`desktop/{desktop-memory-jobs-ui,desktop-memory-learning-v3,desktop-experience-navigation}.test.ts`。
- **删除清单**：runtime.ts 中记忆/经验/用量状态与加载器；面板内重复请求状态。
- **防回归**：域选择器测试；错误/空/分页/删除后不可见路径；`runtime.ts` 预算。
- **风险/规模**：经验/记忆语义敏感（删除、版本、反馈）；M。无产品决策。
- **依赖/并行**：依赖 GOV-21；renderer-store 串行。

### GOV-23 设计系统原语拆分 + token 门禁

- **涉及**：`apps/desktop/src/renderer/{components.tsx,ui-controls.tsx,astryx-provider.tsx,styles.css,layers.css,motion.css}`、`workbar-panels/ToolPanels.css`、其余 CSS 文件；新增 `renderer/ui/`；`scripts/check-renderer-styles.mjs`（新）或 engineering 测试。
- **原则**：P1、P3、P7。
- **现状**：`components.tsx` 入度 35，混放通用 Button/IconButton 与产品 `CapabilityList/WorkspaceModeBadge`；`ui-controls.tsx` 入度 24；622 个硬编码颜色、16 个 `!important`；动效 token 已统一（**不要重做 motion**）。
- **理想态**：`ui/primitives`（Button/IconButton/TextField/TextArea/Select/Switch/Checkbox）稳定接口；产品组合放域目录；颜色/间距/圆角/阴影只允许 token（生成主题除外）；新增硬编码被门禁拦截。
- **迁移方案**：只移动通用原语并保持导出名/行为（re-export 同 PR 内迁移，不留长期别名）；先迁 `ui-controls`，再迁 `components` 的通用部分；产品组件留在原处或移到域。CSS 先处理 `ToolPanels.css`(139 色) 与 `styles.css`(59 色) 的高频值，建立 token 映射；新门禁 baseline 记录剩余文件/数量，禁止增加。`!important` 仅允许跨 astryx 覆盖并注释原因。
- **行为基线**：`desktop/{desktop-pages-astryx,astryx-chat-electron,astryx-workbar-electron,desktop-composer-geometry}.test.ts`；renderer typecheck；用 renderer dev server（Vite）做 320/480/640 三档视觉排查；不得启动 `desktop:dev`。
- **删除清单**：重复按钮/表单样式；通用原语旧路径导出；可被 token 替代的硬编码色值。
- **防回归**：CSS 检查脚本（十六进制颜色/`!important`/裸 px 字体字号上限，生成主题与现有 baseline 例外）；原语导入边界（页面不得直接 import Astryx Button）。
- **风险/规模**：视觉回归；M。无产品决策（不新增深色模式）。
- **依赖/并行**：无前置；renderer-ui 组，可与 GOV-20 并行（不同文件），与 GOV-24 串行（页面依赖原语）。
- **状态**：✅ 已完成（2026-12-01，分支 `gov/w2-design-system`）。原语集中到
  `renderer/ui/primitives.tsx`（Button/IconButton/TextField/TextAreaField/SelectField/
  SwitchField/CheckboxField），`ui-controls.tsx` 删除，`components.tsx` 只保留产品组合；
  59 个消费文件改导入。`styles.css` token 层新增 40 个语义 token，`ToolPanels.css`
  139 处回退色值与 `styles.css` 38 处规则内色值全部 token 化；手写十六进制 353→188，
  `!important` 16→15（`provider-discovery-toggle` 改回非 `!important` 的选择器，
  其余 15 条均在 16 行内注明跨 Astryx 覆盖原因）。新增
  `scripts/check-renderer-styles.mjs`（接入 `npm run lint`）+ baseline
  `scripts/renderer-style-baseline.json`（裸色值 90、裸 px 字号、Astryx 直连 20 个文件，
  只允许下降）+ `tests/integration/engineering/renderer-style-gate.test.ts`。
  另修 Windows 上 `ELECTRON_RUN_AS_NODE=""` 导致 Electron 退化为 Node 的测试环境问题
  （两个 Astryx 基线测试）。

### GOV-24 ConversationPage 拆分

- **涉及**：`apps/desktop/src/renderer/pages/ConversationPage.tsx`、`conversation/{ConversationSurface,ConversationComposer,ConversationTranscript,ConversationGoalControls,useDesktopCommands}.tsx`、`workbar-panels/*Controller`。
- **原则**：P5、P3。
- **现状**：2,134 行、29 个 hooks；提交/队列/模式/编辑/审批/工作栏/快捷键/引述/项目选择集中；部分逻辑已有子组件。
- **理想态**：容器只做路由/布局/域组合；提交与队列、模式控制、消息编辑/引述、审批、工作栏动作拆为 hook/子组件；对外 props 稳定。
- **迁移方案**：先抽纯动作 hook（submit/steer/queue、plan/research/graph、edit/quote），再拆 UI；复用 GOV-21 的会话域；保持快捷键与工作栏协议不变。每步用现有页面组合测试验收。
- **行为基线**：`desktop/{desktop-page-composition,desktop-conversation-surface,desktop-interrupted-input,desktop-goal-controls,desktop-plan-agent-graph-controls,desktop-navigation-contract}.test.ts`。
- **删除清单**：页面内重复状态/处理函数；重复工作栏动作逻辑（若 controller 已有）。
- **防回归**：页面行数预算；关键交互测试；renderer typecheck。
- **风险/规模**：交互密集；M。无产品决策。
- **依赖/并行**：依赖 GOV-21（会话域形状）；renderer-store 串行（在 21 之后可并行于 22？会改页面，不冲突 22 的 runtime.ts；可并行，但需约定接口）。
- **状态**：✅ 已完成（`gov/w3-page-split`，接续阶段 1 `gov/w2-conversation-page`）。`ConversationPage.tsx` 2,134→248 行：页面只做路由/布局/域组合；页面数据投影移入 `conversation/useConversationPageModel.ts`，实时转录合并移入 `conversation/conversation-page-view.ts`（复用 `timeline-view.ts` 与既有 streaming-markdown 渲染链），提交/编辑/首发送路由移入 `useConversationSubmission.ts`，工作栏/快捷键移入 `useConversationWorkbar.tsx`，模式切换、审批、引述、目标控制与条目检查分别有独立 hook；Header/Composer/Transcript 拆为页面区域组件。补全 `renderer-page-budget.test.ts` 行数预算至 ≤420，并新增实时投影回归测试。

### GOV-25 desktop-runtime-service 拆分 phase 1

- **涉及**：`packages/pico-host/src/desktop-runtime-service.ts`(5,942)、`desktop-*-request-handlers.ts`、`runtime-host-*`、`session`/`transcript` RPC 方法。
- **原则**：P5、P3。
- **现状**：单类实现大量 RPC 方法；虽然已有 `desktop-session-request-handlers` 等文件，主体仍集中；方法注册、错误映射、资源查找与业务逻辑混合。
- **理想态**：`DesktopRuntimeService` 只做路由/生命周期/能力检查；每域 handler 模块（session、transcript/subscription、config/provider、memory、workbar/terminal、review/rewind）拥有自己的方法实现与错误映射。
- **迁移方案**：phase 1 只抽 session/transcript/approval/prompt 方法（与 GOV-13 类型改动协同），保留类公开方法签名与 RPC 行为；每个 handler 接收窄依赖接口（store、workspace service、reporter），避免回指 service 大对象。
- **行为基线**：`tests/integration/desktop/{desktop-domain-request-handlers,desktop-conversation-surface,desktop-live-subscription,desktop-conversation-pagination}.test.ts`、`runtime/runtime-host-request-lifecycle.helpers.ts` 相关测试。
- **删除清单**：service 内对应方法体与重复错误映射；本地 helper。
- **防回归**：RPC 方法 → handler 的覆盖测试（每个方法至少一次 contract 调用）；service 行数预算。
- **风险/规模**：RPC 行为面广；M。无产品决策。
- **依赖/并行**：无前置；host-services 组，与 GOV-26 文件不重叠可并行。
- **状态**：✅ phase 1 与只读投影阶段已完成（`gov/w2-host-split-25`、`-2`、`-3`、`-4`、`-5`、`-6`）。
  `desktop-runtime-service.ts` 5,948→3,042 行：Session 目录（list/get/create/archive/pin/
  delete/rename/fork）移入 `desktop-session-catalog-service.ts`，队列（update/remove/
  reorder/moveToNext/steer/consume）移入 `desktop-session-queue-service.ts`，会话设置移入
  `desktop-session-settings-service.ts`，workbar 查询/任务/工件/trace/Graph 监督移入
  `desktop-workbar-query-service.ts`，usage 投影移入 `desktop-usage-service.ts`，
  changes 审阅/应用与 rewind 预览/恢复移入 `desktop-review-query-service.ts`，
  transcript subscription 元数据与通知持久化移入
  `desktop-transcript-subscription-service.ts`，approval/plan/prompt 响应移入
  `desktop-interaction-request-handlers.ts`；hooks/operations/plugin 管理面移入
  `desktop-admin-request-service.ts`；goal 读取/控制与自动评估移入
  `desktop-goal-request-service.ts`；手动压缩移入 `desktop-compaction-service.ts`；
  send/revise/cancel 与首次发送幂等准入移入 `desktop-run-request-service.ts`（输入
  归一化抽到 `desktop-run-input.ts`）；admission lane 提为共享
  `desktop-session-admission.ts`。service 只保留路由、生命周期与 workspace/import/
  side-chat 生命周期。新增域 contract 测试与
  `tests/integration/engineering/desktop-runtime-service-split.test.ts` 行数/结构门禁。
  phase 2 已完成（`gov/w2-run-exec-split`，2026-12-03）：service 3,042→2,510 行。
  Run 执行链（输入/附件/Skill/Agent 归一化、Session 准备、活动 Run 查询、输入提交与
  前台 Run 启动/幂等）下沉到 `desktop-run-execution-service.ts`；
  goal 续跑准入/恢复、goal 终态登记与 `goalRunCompletion` 投影下沉到
  `desktop-goal-continuation-service.ts`。send/revise 请求准入仍归
  `desktop-run-request-service.ts`，公开方法与事件顺序不变。剩余阶段：
  workspace/import/side-chat 生命周期。

### GOV-26 agent-runtime 拆分

- **涉及**：`packages/pico-host/src/agent-runtime.ts`(5,260)、`runtime-assembly`/`runtime-hook-assembly`、`atomic-memory-runtime`、`execution-learning-*`、`agent-graph-*`。
- **原则**：P5、P3。
- **现状**：AgentRuntime 同时承担 Session/Provider/Tool 装配、Run 启动、Hook/MCP、记忆/经验接线、Graph 执行与错误恢复。
- **理想态**：装配（composition）、运行生命周期、记忆/经验接线、Graph 边界四个模块；AgentRuntime 只保留稳定构造与 `execute`。
- **迁移方案**：phase 1 抽“记忆/经验接线”（自动提取调度、execution learning host 注册、experience feedback），因其已有独立 host 模块；再抽 Graph 执行适配。保持 AgentRuntime 公开方法与事件顺序不变。
- **行为基线**：`tests/integration/runtime/{runtime-assembly,agent-runtime-sandbox-boundary,agent-engine-guardrail,lifecycle-races}.test.ts`、`memory/{atomic-memory-host-lifecycle,execution-learning-worker,desktop-atomic-memory-service}.test.ts`、`graph/*`。
- **删除清单**：AgentRuntime 内重复装配/注册代码；未使用参数/局部状态。
- **防回归**：运行事件顺序/装配快照测试；`agent-runtime.ts` 行数预算。
- **风险/规模**：启动/关停顺序敏感；M。无产品决策。
- **依赖/并行**：无前置；host-services 组，可与 GOV-25 并行。
- **状态**：✅ 已完成（2026-12-02，分支 `gov/w2-host-split-26`、`gov/w2-host-split-26-2`）。
  `agent-runtime.ts` 5,323 → 4,393（phase 1）→ 3,246 行。phase 1 把记忆/经验接线迁入
  `agent-runtime-memory-wiring.ts`（`AgentMemoryWiring`：信任门、atomic-memory 召回/提取、
  execution learning host、experience feedback），Graph 工具注册与计划绑定迁入
  `agent-runtime-graph-wiring.ts`。剩余阶段按职责拆出：审批链（Hardline/Plan 安全门、
  交互权限、审批 diff、write_file 提交绑定）迁入 `agent-runtime-approval-wiring.ts`；
  Provider 配置、工具 registry 构建/allowlist 裁剪、后台策略准入与上下文预算迁入
  `agent-runtime-assembly.ts`；Session 获取/fork 校验、configured child 执行边界准入、
  Plan 执行中断与继承授权解析迁入 `agent-runtime-session-lifecycle.ts`。
  `AgentRuntime` 公开方法与事件顺序不变；防回归 `engineering/source-layout-contract.test.ts`
  预算降至 3,260 行并锁定“不得重新内联拆分边界”。

### GOV-27 错误分类/wire 映射 + finishReason

- **涉及**：`packages/core/src/{provider-interface,provider-errors}.ts`、`packages/protocol/src/runtime/{errors,validation}.ts`、`packages/remote-gateway/src/errors.ts`、`pico-host/src/local-runtime-client.ts`、`runtime/provider-failure-classification.ts`、`pico-host/provider/ai-sdk-provider.ts`、`runtime/{agent-engine,full-compactor}.ts`。
- **原则**：P1、P2。
- **现状**：`finishReason?: string` 在 core，runtime 比较 `"length"`，host 比较 SDK `"error"|"interrupted"|"other"`；错误类别/码在 protocol/remote/gateway/client 各自维护；2,957 处裸 `throw new Error`。
- **理想态**：core 定义 `FinishReason`（归一化）与错误类别（如 `invalid_params|conflict|not_found|unavailable|timeout|internal|permission`）；Provider adapter 归一化 SDK 值；protocol/remote 映射到自己的错误码；业务错误携带稳定 code。
- **迁移方案**：先只做 finishReason（低风险、局部），再加错误类别枚举与映射函数；不要求一次替换 2,957 处 `throw new Error`，先在边界（RPC、Provider、Gateway）统一映射，内部领域类保留。ADR 记录“类别在 core，码在协议”。
- **行为基线**：`provider/{provider-retry-current-errors,model-response-diagnostics,unified-provider-protocols}.test.ts`、`runtime/{recovery,lifecycle-races}.test.ts`、`desktop/{desktop-continuity-approval-race,desktop-error-*}`、`remote/*`。
- **删除清单**：runtime/host 对 SDK finishReason 字面量的直接比较；重复错误码常量（保留协议前缀）。
- **防回归**：归一化表驱动测试（SDK 值 → FinishReason）；RPC 错误映射快照；禁止 core 暴露未归一化 string。
- **风险/规模**：错误码影响客户端分支与重试；M。**已决策**：方案 A（统一类别 + 各协议投影）。
- **依赖/并行**：依赖 GOV-02；core-exports 串行（在 GOV-08 后，避免同文件冲突）。
- **状态**：✅ 已完成（2026-12-01，分支 `gov/w2-error-codes`，ADR-0017）。core 新增
  `ERROR_CATEGORIES`/`ERROR_CATEGORY_PROFILES` 与归一化 `FinishReason`（`normalizeFinishReason`、
  `isTruncatedFinishReason`、`isFailedFinishReason`）；daemon/remote/gateway/relay/host
  client 全部改为 code → core 类别投影，gateway 删除独立状态/重试表，host 删除
  操作码 switch；Provider 适配器归一化 SDK `finishReason`，runtime/host 不再比较 SDK 字面量。
  `remote-relay` 新增零依赖 `@pico/core` 声明依赖，镜像同时打包 core。防回归：
  `tests/integration/engineering/error-category-projection.test.ts` 与 canonical 原语门禁。

### GOV-28 环境变量 schema 与 allowlist

- **涉及**：`packages/pico-host/src` 的 104 处 `process.env`；`packages/runtime/src/{host-shell,minimal-child-process-env}.ts`；`apps/desktop/src/main/{gateway-entry,gateway-supervisor,gateway-system-supervision}.ts`；`packages/cli/src/{main,model-commands}.ts`；`packages/remote-relay/src/cli.ts`；`scripts/check-architecture-boundaries.mjs`。
- **原则**：P1、P7。
- **现状**：约 45 个键散读；`PICO_HOME` 已收敛（正面）；`LLM_*` 只在 CLI；平台键（SystemRoot/PATH/WINDIR）多处重复。
- **理想态**：host 定义 `PicoEnv` schema（键/类型/默认/敏感/是否允许空），启动时解析一次并注入；平台探测键可白名单直读；禁止其他业务代码裸读。
- **迁移方案**：先列键清单（脚本生成），分类：产品配置、Provider 凭证、平台探测、测试/benchmark、打包；为产品配置建 schema；保留 `process.env` 作为组合根输入。门禁先 baseline 禁止新增，逐文件迁移。
- **行为基线**：provider `config-api-key-security`/`user-config-api-key`、desktop `desktop-main-bundle-startup`、runtime `headless-*`、relay/gateway CLI 测试。
- **删除清单**：业务模块的散读；重复平台键拼接（保留 host-shell 单一实现）。
- **防回归**：engineering 测试扫描 `process.env` 并对照 allowlist；schema 解析单测（空值/非法值/敏感不日志）。
- **风险/规模**：环境注入影响启动；M。无产品决策。
- **依赖/并行**：依赖 GOV-02（错误/guard 原语）；host-runtime 组，可与 GOV-29 并行（不同文件）。
- **状态**：✅ 已完成（2026-12-01，分支 `gov/w2-env-schema`）。`@pico/core/env` 的
  `PICO_ENV_SCHEMA`/`parsePicoEnv` 成为唯一权威（键/类型/默认/敏感标记，纯解析不读
  `process.env`）；pico-host、runtime、storage、CLI、commands、remote-relay、Desktop 的
  产品键散读改为 schema 读取；删除 `pico-home.ts` 重复解析、`isTruthyEnv` 与
  `.env.example` 中已退役的 `FEISHU_*`。新增 `env-schema-contract` 门禁扫描生产源码的
  `process.env` 按键（含动态访问白名单），未声明键立即失败；平台键登记
  `PLATFORM_ENV_KEYS` 后允许直读。

### GOV-29 日志端口与 console 收敛

- **涉及**：`packages/core/src/logging.ts`（新端口）、`pico-host/src/logger.ts`、`packages/cli/src/terminal-reporter.ts`、`apps/desktop/src/main/*.ts`（15 处 console）、`packages/remote-relay/src/cli.ts`、`packages/remote-gateway/src/cli.ts`。
- **原则**：P1、P7。
- **现状**：pino 只在 pico-host；Desktop main/relay/gateway 直接 console；CLI terminal-reporter 是产品输出但与其他日志混在一起。
- **理想态**：core `Logger` 端口（debug/info/warn/error + 结构化 context）；pico-host pino 实现；Desktop main/relay/gateway console adapter（带前缀/JSON 选项）；CLI 产品输出显式 `TerminalReporter`，不伪装成 logger。
- **迁移方案**：先定义端口与 `silentLogger` 测试实现；host logger 实现端口；Desktop main 把 `console.error` 换成注入 logger（默认 console adapter）；relay/gateway CLI 保留 stdout 产品输出，错误走 logger。禁止一次性改 host 内 33 个 logger 导入（它们已结构化）。
- **行为基线**：desktop `desktop-main-bundle-startup`、`desktop-runtime-supervisor` 相关测试；relay/gateway CLI 测试；`LOG_LEVEL`/`TUI_DEBUG` 行为不变。
- **删除清单**：业务代码裸 console（保留启动兜底/CLI 输出白名单）；重复格式化。
- **防回归**：engineering 测试禁止生产代码 `console.*`（白名单：entrypoint 兜底、CLI 输出）；logger 端口契约测试。
- **风险/规模**：日志可用于故障诊断，字段不能丢；M。无产品决策。
- **依赖/并行**：依赖 GOV-02；core-exports 串行（GOV-27 之后）。
- **状态**：✅ 已完成（2026-12-02，分支 `gov/w2-logging`）。`@pico/core/logging` 提供
  `Logger`/`LoggerMethod`/`silentLogger` 与无全局 console 依赖的 `createConsoleLogger`
  （前缀/JSON/minimumLevel）；pico-host pino 直接实现端口，33 处调用点未改；Desktop main
  15 处 `console.error`、relay/gateway 命令错误改用 adapter；CLI `TerminalReporter`
  保持显式产品输出。新增 `logging-contract.test.ts` 锁定端口行为并扫描生产源码裸
  `console.*`（仅放行 CLI 产品输出与启动兜底）。

### GOV-30 命名规则 + 高混淆项重命名

- **涉及**：`pico-host/src/input/`、`types.ts`/`values.ts`、`desktop-*`/`product-*`/`runtime-*` 前缀；新增 `docs/architecture/naming.md` 或 ADR。
- **原则**：P5。
- **现状**：见 DEV-13/14/15；`input/` 过载、通用文件名、包名前缀不一致。
- **理想态**：规则：目录名表达业务域而非技术角色；禁止裸 `types/values/utils/helpers`；前缀只表达所有者（`desktop-` 表示 Desktop RPC 协议层）；包不轻易改名。
- **迁移方案**：只重命名高混淆项：`input/` 拆为 `config/` 与 `documents/`（**仅当**能证明文件边界稳定；否则只改文件名）；`types.ts` → `<domain>-types.ts`；`values.ts` → `<domain>-values.ts`。不重命名 `pico-host` 包；不做全仓目录迁移。
- **行为基线**：typecheck/build；无行为测试（纯重命名），但需跑至少一条主路径集成测试。
- **删除清单**：旧文件名与旧 import 路径；不保留 re-export。
- **防回归**：engineering 命名测试（禁止新增裸 `types.ts`/`values.ts`；包名前缀规则）。
- **风险/规模**：大面积 import 改动；S。无产品决策。
- **依赖/并行**：最后做；naming 组，避免与其他大改并行。
- **状态**：✅ 已完成（2026-12-02，分支 `gov/w3-naming`）。规则见
  `docs/architecture/naming.md`；`pico-host/src/input/` 按稳定边界拆为
  `config/`、`documents/`、`prompt/`，裸 `types.ts`/`values.ts` 按域改名并删除旧
  import；`tests/integration/engineering/naming-contract.test.ts` 锁定目录、文件名与包前缀规则。

### GOV-31 生成物 freshness 门禁

- **涉及**：`packages/pico-host/src/{model-pricing,model-capabilities}.generated.ts`、`apps/mobile/src/terminal.generated.ts`、`apps/desktop/src/renderer/astryx-theme/pico.css`、`scripts/sync-model-*`、`scripts/build-astryx-theme.mjs`。
- **原则**：P1、P7。
- **现状**：14k 行生成数据无 freshness 测试；`.prettierignore` 策略不一致；人工修改可悄悄漂移。
- **理想态**：生成文件头部标注源/命令；CI `--check` 重新生成并比较（离线可用时）；生成文件不参与人工格式检查；类型/构建仍编译。
- **迁移方案**：为每个生成器加 `--check`（生成到临时文件比较），接入 engineering 测试；网络型脚本（models.dev）不默认联网，使用仓库快照比较。
- **行为基线**：现有 `sync-model-pricing`/`sync-model-capabilities` 脚本；`catalog-usage-billing`、`desktop-model-catalog` 测试。
- **删除清单**：无；避免手工编辑生成文件。
- **防回归**：freshness 测试（生成结果与仓库一致）；生成文件头校验。
- **风险/规模**：生成器依赖网络/版本；S。无产品决策。
- **依赖/并行**：无；build 组，可与 GOV-04 并行。
- **状态**：✅ 已完成（分支 `gov/w1-freshness`）。`check:freshness` 汇总门禁在 CI 与工程测试中运行：`sync-model-pricing`/`sync-model-capabilities` 从仓库快照离线重建后比较（capabilities 新增 `scripts/model-capabilities/snapshot.json`，`--refresh` 才联网），Astryx 主题沿用 `--check` 比较并对 Windows CRLF 归一化；过期时打印文件与重建命令。

### GOV-32 架构文档漂移修复

- **涉及**：`docs/architecture/pico-package-boundaries.architecture.{json,html}`、`docs/architecture/{01-engine,02-tools,04-provider-entry,05-infra-safety,13-progressive-disclosure}.md`、`ARCHITECTURE.md`、`docs/README.md`、`docs/decisions/24a` 等。
- **原则**：P1。
- **现状**：边界图仍画 `src/*` 兼容层；至少 12 个文档以旧路径为定位基准；ARCHITECTURE §13 依赖图不完整；本次新增 ADR 目录需加入索引。
- **理想态**：冻结图删除或重新生成；旧文档加“历史路径 → 当前包”对照或明确标注只读历史；ARCHITECTURE 依赖图与 `dependency-graph.md` 一致；docs/README 链接 ADR 与新架构图。
- **迁移方案**：优先删除/重生成 `pico-package-boundaries.*`（它已声明是冻结快照，但内容错误）；旧文档只在标题下加一行“当前实现路径见 …”，不重写正文；更新 ARCHITECTURE §3/§13 与 docs/README。链接检查可用简单脚本。
- **行为基线**：无代码行为；`npm run format` 与 markdown 链接检查（新增脚本可选）。
- **删除清单**：错误的 legacy-src 图内容；失效链接。
- **防回归**：文档链接测试（可选，基于 markdown 相对路径存在性）。
- **风险/规模**：低；S。无产品决策。
- **依赖/并行**：无；docs 组，可随时执行（但与 GOV-01/16 的最终边一致后再定稿）。
- **交付记录（2026-11-30）**：冻结图已删除；`00/01/02/04/05/13/15/18` 与决策 24a 已补路径对照；
  `ARCHITECTURE.md §3/§7.2/§9.2/§13` 已更新；`docs/README.md` 已索引 ADR 与治理文档；
  失效的 parity guide 链接已改为 `packages/*`。未新增链接门禁（本任务限定只动 `docs/`，
  GOV-32 该门禁本来就是可选项）。

### GOV-33 进程级状态标记与评审

- **涉及**：`dependency-graph.md §5` 列出的 17 处；重点 `pico-host/config/session-settings.ts`、`client-capability-grants.ts`、`atomic-memory-runtime.ts`、`execution-learning-*`。
- **原则**：P2、P4。
- **现状**：无 `@process-local-cache` 标记；`settingsBySession` 与 durable settings 的关系未说明；全局授权单例无所有权说明。
- **理想态**：每处标注：`@process-local-cache`（可丢失，重建路径）、`@process-local-lock`（只做串行化）、或“事实权威”（必须持久化）。`settingsBySession` 要么改为 durable 派生缓存，要么删除。
- **迁移方案**：逐个读使用点，按规则标注；对 `settingsBySession` 做一致性测试（读 durable 后再读缓存），若无法证明一致则改为每次从 durable/端口读取。`client-capability-grants` 检查是否真的需要全局单例（测试夹具是否注入）。
- **行为基线**：runtime 生命周期/daemon ownership 测试、memory host lifecycle、desktop capability scope 测试。
- **删除清单**：无所有权/重建说明的模块级可变状态；重复缓存。
- **防回归**：engineering 测试要求模块级 `Map/Set` 声明带标记注释或位于白名单；ADR-0001 模板增加状态检查项。
- **风险/规模**：可能触及会话设置语义；S/M。无产品决策。
- **依赖/并行**：无；state 组，可在 W1 后段做。

### GOV-34 记忆/经验四域所有权 ADR

- **涉及**：`core/{atomic-memory-*,task-experience-contracts,execution-learning-contracts,experience-feedback-contracts}.ts`、`storage/sqlite/{atomic-memory-schema,execution-learning-store,experience-feedback-store,task-experience-*}`、`pico-host/{atomic-memory-*,task-experience-*,execution-learning-*,experience-feedback-runtime}.ts`。
- **原则**：P1、P4。
- **现状**：四域共享 `memory.sqlite` 与 `MemoryItemSource`；身份/生命周期/删除语义不同但无单一所有权表；存在跨域引用（experience source 可指向 task candidate / execution evidence）。
- **理想态**：ADR 明确：每个身份（Item/candidate/lesson/use/effect）的权威、版本、删除/失效、RPC 面、跨域引用规则；明确哪些是同一 bounded context，哪些是独立域。
- **迁移方案**：只写 ADR 与所有权矩阵，不改代码；附“如果合并”的评估（数据迁移、删除语义、RPC）与“保留四域”的约束（禁止复制身份/正文）。后续代码任务由决策派生。
- **行为基线**：无代码变更；引用 `docs/architecture/2026-10-16-memory-remediation.md` 与现有测试。
- **删除清单**：无（决策任务）。
- **防回归**：ADR 一旦确认，新增跨域身份需更新矩阵；engineering 测试可断言四域 schema 版本与所有者。
- **风险/规模**：**待确认**（产品/领域决策）；S。若选择合并，另立 L 任务。
- **依赖/并行**：无；docs 组。建议 W0 完成，避免后续 worker 在错误前提上重构。
- **交付记录（2026-11-30）**：ADR-0014 草案已成稿（Proposed）；含四域身份矩阵、方案 A/B、
  数据迁移/删除/RPC 评估与推荐 B（执行学习并为经验证据子域，不迁移数据）。
- **交付记录（2026-12-01，W2 决策落地）**：主人确认决策 3B，ADR-0014 置为 Accepted，
  新增 [ADR-0015](../adr/0015-execution-learning-evidence-subdomain.md) 记录落地方案。
  契约合并：`ExecutionLearningStore` → `ExperienceEvidenceStore`，
  `TaskExperienceStore extends ExperienceEvidenceStore`；schema 合并：删除
  `task-experience-schema.ts`，`experience-schema.ts` 成为 13 张经验表的唯一所有者
  （v20 不变、无数据迁移）；存储/宿主合并：`SqliteExperienceStore` 单实现，
  `SqliteMemoryItemStore.taskExperiences` 单一端口，删除 `executionLearning` 字段与 getter 别名。
  防回归门禁 `scanExperienceDomainOwnership` 与集成断言
  `tests/integration/engineering/experience-domain-ownership.test.ts` 已接入。

## 5. 并行执行计划（建议）

### 5.1 可直接并行的文件集

| 并行组                 | 任务                                       | 互不重叠说明                                 |
| ---------------------- | ------------------------------------------ | -------------------------------------------- |
| gate（串行）           | GOV-01 → GOV-03 → GOV-16/14 的规则接入     | 同一脚本/测试                                |
| core-exports（串行）   | GOV-02 → GOV-07 → GOV-08 → GOV-27 → GOV-29 | `core/src/index.ts`/package.json             |
| helpers                | GOV-05 ∥ GOV-06                            | 不同文件；同包但不同模块                     |
| storage（串行）        | GOV-09 → GOV-10 → GOV-11；GOV-18 可并行    | 前者同 atomic-json；18 不同文件              |
| transcript/media       | GOV-12 ∥ GOV-13                            | 不同包/文件                                  |
| renderer-store（串行） | GOV-20 → GOV-21 → GOV-22 → GOV-24          | 同一 runtime.ts/页面                         |
| renderer-ui            | GOV-23 ∥ renderer-store 前两阶段           | components/CSS vs runtime.ts；与 GOV-24 串行 |
| host-services          | GOV-25 ∥ GOV-26                            | desktop-runtime-service vs agent-runtime     |
| docs                   | GOV-32 ∥ GOV-34 ∥ GOV-31                   | 纯文档/脚本                                  |
| boundary               | GOV-17 ∥ GOV-19                            | 不同文件；17 改门禁需 gate owner             |
| build                  | GOV-04 ∥ GOV-31                            | tsconfig vs 生成脚本                         |

### 5.2 串行链路（先做 → 后做）

1. **GOV-01 → GOV-03**：先让自引用可见，再修循环。
2. **GOV-02 → GOV-05/06/07/08/27/29**：core 原语先落地，迁移分开做。
3. **GOV-09 → GOV-10 → GOV-11**：底层 commit → 策略层 → 配置 Store。
4. **GOV-20 → GOV-21 → GOV-22 → GOV-24**：store 域拆分完成后页面才拆。
5. **GOV-16 → GOV-14 → GOV-15**：命令契约移动会改 CLI exports，再做公开面裁剪与弃用删除。
6. **GOV-13 → GOV-25**：Transcript 类型统一后，desktop-runtime-service 的 transcript handler 才拆得干净。

### 5.3 可独立开工的“小闭环”（适合单 worker 首日）

- GOV-01（门禁）
- GOV-02（core 原语）
- GOV-09（atomic sync）
- GOV-12（`registeredMedia`）
- GOV-13（Transcript 类型）
- GOV-19（工作区命名）
- GOV-31（生成物 freshness）
- GOV-32（文档漂移）
- GOV-33（状态标记）
- GOV-34（四域 ADR）

## 6. 验收与风险

### 6.1 每批结束必须运行

- `npm run check:architecture`（若环境无依赖，先 `npm ci`）。
- `npm run typecheck` + 受影响应用的 typecheck（desktop/mobile）。
- 受影响集成测试：storage/runtime/tools/provider/memory/desktop/tui 按任务表。
- 若改 renderer 视觉：renderer Vite 预览 + 现有 Electron 集成测试；不得启动 `desktop:dev`。

### 6.2 全局风险

| 风险                           | 缓解                                                         |
| ------------------------------ | ------------------------------------------------------------ |
| 大规模 import 迁移引入循环     | 每批后跑 cycle 门禁（GOV-01 后覆盖自引用）                   |
| exactOptional 统一暴露大量错误 | 先记录清单，按包提交；不在同一 PR 混行为改动                 |
| 原子写/配置迁移降低并发保证    | 保留 CAS/租约测试；Windows 专项必须跑                        |
| Renderer 拆分改变加载时序      | 先抽纯函数并重建现有事件序列测试；保持 context 字段          |
| 公开面裁剪破坏打包/动态引用    | 删除前全仓 `rg` 说明符+字符串；`build:packages` 与桌面冷构建 |
| 设计 token 迁移造成视觉回归    | baseline 门禁 + 三档宽度/主题截图（遵循 design-qa 方法）     |
| 记忆/经验域误合并              | GOV-34 决策先行；未决策前只做所有权文档，不改数据            |

### 6.3 不应在本池中出现的工作（已治理或明确不做）

- composer 几何稳定化、流式 Markdown 增量渲染、ConfirmDialog 统一、experience 采集 bounded 后台续跑、
  依赖 audit 门禁、`task_experience` path 规范化：**已完成，不重复**。
- 不新建 `PLAN.md`/`TODO.md`；不默认提交/推送；不启动 `desktop:dev`。
- 不为“形式统一”合并语义不同的概念（如不同截断单位、不同 ViewModel、不同协议错误码）；
  先写 ADR 再改。
