# Pico 记忆整改：集成候选的行为与验证边界

核对日期：2026-10-16；生产接线与性能测量基线为 Schema v20 集成候选 `2a8be62f31cd128fc1f9955cbf6d88d6808cae78`。本文不是已发布版本或全部验收完成的声明。本文替代旧[架构说明](14-workspace-memory.md)和[技术长文](../pico-memory-technical-guide.md)中的当前状态、Schema、恢复和召回说明；旧文保留为历史快照。

本轮保留用户级 SQLite、原始事件来源、事实与经验分层、版本检查和删除屏障。主要改变是：自动整理只做可证明的无损重复归档；新写入统一个人信息准入；续接问题可以找到原任务检索锚点；案例有独立身份与实际请求证据；持久待办、已登记工作区恢复、可失效候选缓存与单一本地词法索引已接入生产路径。受控恢复回归已通过；实际范围预算与有限模型脚本的同候选结果见交付验收记录，不能据此推导自然学习或所有意图的质量。

## 已实现与尚未验收

| 范围                                                                      | 当前状态                                                                                                      |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 无损重复整理、统一新写入安全准入                                          | 已实现，已有真实临时 SQLite＋脚本模型回归；没有批量改写历史数据                                               |
| 查询续接锚点、本地有限别名、旧候选发现、方法/case trace                   | 已接线，已有本地确定性回归；检索成功不能推导采用或验证成功                                                    |
| 持久提取待办、源事件 reconciliation、跨登记工作区启动 helper、任务观测 UI | 已接线，未到期待办、租约到期、撤权、删除与关停回归通过；v20 将实际范围调用槽跨 job/重领/重启共享              |
| 候选缓存                                                                  | 生产 Store 已提供独立持久 revision，Builder 按 revision 启用缓存；跨连接修改/删除仍重验，不缓存授权或最终正文 |
| 单一本地词法索引                                                          | v19 已接入生产 Schema/Store；独立旧扫描 oracle 与实际生产路径等价性回归通过，已有真实生产候选测量             |
| 真实模型验收                                                              | 有限脚本及同候选结果见交付验收记录；脚本存在、类型检查或默认跳过不等于通过，也不证明自然学习/全意图质量       |

Schema 由 storage 单一所有者维护，当前集成候选为 v20：v17 引入持久提取 jobs，v18 增加独立 revision，v19 接入词法索引，v20 将调用预算绑定到实际处理范围的 operationId 槽。v20 新增预算表后的生产性能已单独复测；预算、恢复与迁移的同候选验证范围见交付验收记录。旧文的 v9/九表或 v13/26表不代表现状；实际打开与迁移以 [atomic-memory-schema.ts](../../packages/storage/src/sqlite/atomic-memory-schema.ts) 的最终组合为准，不能手动修改 user_version 代替迁移。

实验版本 v17–v19 的活动 job 若无法可靠重构已经花费的范围/调用身份，迁移保守标为 blocked，不能猜测余额并继续调用。真实升级基线 v16 尚不存在这些活动 job 状态，不受该实验状态兼容分支影响。此规则不批量删除已保存的 Item，也不重新授予源准入。

## 事实、经验与原始事件各存什么

各工作区的 `pico.sqlite` 是原始消息、工具事实、Run 终态、checkpoint、会话设置和执行证据的权威来源。`$PICO_HOME/memory.sqlite` 保存长期记忆、经验与处理回执。同一 PICO_HOME 共用用户级开关；不同 PICO_HOME 隔离。global 内容只在符合准入的工作区使用，workspace 内容必须匹配其 workspace key。内部处理身份包含 workspace 和 session，不能只按同名 session 串联进度。

事实记忆使用 Item：正文、类型、陈述类型、时间类型/区间、观察时间、scope、版本、生命周期；keys 服务本地检索，sources 绑定原始 session/run/turn/event。常规事实提取只承认原始用户文本；助手文字可解释指代，工具结果和压缩摘要不自动变为用户事实。引文和模型可见范围都须核验，但引文逐字存在不保证语义解释绝对正确。

任务经验使用 task/observation/candidate/job、原生证据及引用/效果账本。case 是有来源的历史过程，method 是受审核、适用范围与当前条件约束的方法候选。经验引用身份与 Item 身份分开：candidateId、内容版本、记录修订不能伪装成 itemId。方法的审核、原生执行证据、引用是否实际送入请求、是否采用以及后续效果，是不同事实，不能相互替代。纯成功任务的自动经验反思仍默认关闭。

会话日志、长期内容与压缩视图的生命周期独立。删除长期内容不删除原始聊天；删除会话不会自动抹去已提交 Item，但来源可能变得不可读。删除代次阻止旧任务恢复已删除的记忆。用户可添加、更正、归档/恢复、删除、管理开关及查看处理状态；当前内容是否可用由实时状态决定。

## 写入触发与持久恢复

| 入口                       | 准入与完成含义                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 普通正常完成 Run           | 原终态必须携带合法自动提取准入；受用户开关、自动策略、工具可用性、信任与运行路径约束。失败、取消、recovered 终态不冒充正常完成准入         |
| `memory_extract({})`       | 登记显式提取请求，accepted 只表示已登记。仍需源 Run 正常完成或合法边界，不能提前当成已保存或额外授予工具权限                               |
| 合法 compaction checkpoint | 已提交覆盖范围与准入后可在 Run 尚未结束时安排提取；摘要本身不成为用户证据                                                                  |
| `memory_remember({})`      | 前台独占工具步骤并等待真实回执；请求不带模型任意提供的记忆正文。失败或未保存不能伪报成功，也不能仅因尝试过 remember 就压掉后续合法自动提取 |
| 明确保留助手回复           | 唯一定位授权用户事件和对应已完成助手原文，保存双来源参考笔记，标识未经独立核实；不把它升格为用户事实                                       |
| 手动添加/更正              | 本地校验与版本检查，操作同一权威库；不依赖后台模型重新猜用户意图                                                                           |

持久待办只保存源身份、冻结范围、触发和授权/删除屏障等调度 metadata，不复制整份聊天正文。应先有同一源事件库中合法、可恢复的准入事实，再投影中央 job；中央队列不能补造源权限。终态/checkpoint 的 admission 可选，缺失不能推定曾经允许。原事件已提交而 job 尚未投影的窗口，由 Runtime reconciliation 按原 admission 补投影。

启动恢复从既有登记列表出发，只进入受信且实际已有 `pico.sqlite` 的工作区，逐 session 核对已发布 catalog、cwd、未归档、持久 agent 设置、非 side 会话、已知且非 external boundary，并使用该 session 当前持久 modelRouteId。它不扫描任意目录、不借当前打开的 A 会话权限恢复 B，也不创建新前台 Run。模型使用独立 Provider/费用账本 lease；缺源工具上下文不伪造 Tool 定义。

每次 claim/模型阶段/提交仍须复核当前策略和代次；Host gate 重读登记、信任、catalog、设置与路由。关停使用主 atomicMemoryLifecycle：停止新工作，等待已开始工作及资源释放。待办状态用于区分等待、领取执行、有限延后、完成和终止；实际保存以事务回执和 cursor 为准。跨两个数据库不承诺“恰好执行一次”，靠稳定操作身份、租约与幂等提交防止重复写。

受控合成 SQLite 回归已验证：A 的合法源 terminal→job 窗口、B 重启时尚未到期待办在无新输入下自动恢复；未过期外部租约不抢占，到期以新 fence 唤醒；关闭前停止后续 claim，已开始模型与 lease disposal 会被等待；当前撤权、自动开关和删除代次阻断旧工作。此前 pending job 缺唤醒的问题已修复，不再作为当前已知失败。空登记列表不申请无用 daemon residency。

每范围的调用预算不能仅靠 job 计数。v20 将实际模型调用槽绑定到稳定 operationId：初始处理范围最多3次，失败后的同一固定恢复范围最多额外3次；跨 job、重领与重启共享对应槽，不能每换一个 job 就重置。proposal、localized、canonicalize、失败尝试都占用额度；不允许扩大/改写恢复范围来重新取得额度。源证据、operationId、花费身份不能可靠重构时暂停，不推定存在未花费预算。恢复 helper 不另造第二套 timer 或无限重试；预算与恢复的同候选验证范围见交付验收记录；本地回归不等于真实进程故障注入或自然学习行为证明。

## 程序可以归档哪些内容

自动整理只接受 duplicate：同 scope、kind、statementType、完整时间元组（含观察时间）和正文，且保留项覆盖被归档项的全部来源身份与检索键 metadata，才能无损归档。程序再次验证，模型提案本身不构成替代证明。

superseded、stale、low_value 不自动执行。updatedAt 是编辑时间，不是事实有效时间；同键、时间重叠、未知时间、多值和跨年度事实不能据此判定旧内容过时。用户明确更正仍走现有精确归因与归档路径，不被保守自动规则阻断。保留租约/版本/删除检查、6小时冷却、最多256个候选和整批30天撤销；不自动恢复历史归档。

## 新写入统一安全准入

事实提取的 proposal 与 canonicalize 对正文、keys、实际引文复用手动保存、助手笔记及经验使用的现有分类器。邮箱、电话、证件/支付类个人信息等 quarantine 结果按不写处理；secret 继续拒绝。不会把脱敏改写偷偷当作用户要求保存的原文。

显式 remember 还检查授权可见的原始证据，避免模型把敏感请求改写为安全摘要后冒充保存；自动混合批次可只过滤不安全候选、保留安全项。归整包括 NFKC、空白和与持久化相同的零宽字符处理。诊断保留受控原因码，不记录原始敏感正文。没有新增隐私授权豁免，也没有批量清洗历史记录；这些规则是当前可检测类别，不保证识别所有个人信息或秘密。

## 当前问题怎样变成召回参考

自动召回、主动事实搜索和预览共用 ContextBuilder。先收集路径、完整词和 CJK 双字信号，总量最多32；精确/前缀 key、正文和有限近期补位各有独立窗口，再按授权、生命周期、版本、资格和预算构造低信任原文引用。正文匹配不以“最近500条”作为全库资格边界。长事实优先保留完整条件/否定和原文区间；预算不足时跳过，不能把截断半句变成确定结论。

自动召回默认每个用户轮一次（`defaults.memory.autoRecallScope = "user_turn"`）：同一用户事件 id 在一个 Run 内只构建一次 block，后续模型轮不查记忆索引、不扫描候选、不渲染、不计 token、不写 trace，但仍做 2 次轻量 revision/设置读取用于失效判定。无 repository 的 profile（isolatedHeadless、子代理、operator 或 Run 开始时未信任）写入哨兵轮标记，后续模型轮同样不重复 admission 检查与 trace；identity 恢复可用后允许重建一次。用户轮身份优先取规范用户事件 id，缺失时用 prompt 的稳定 hash。同一用户轮内 memory revision 或设置版本变化时允许重建一次；Run 内只保留最近一次用户轮的轮标记（key、memory revision、设置版本），随 wiring 实例释放，用于失效判定而不复用 block；真正的跨轮 block 缓存留待 P1。`autoRecallScope = "model_turn"` 保留旧行为（每个模型轮重新召回），用于回退与 A/B。自动预算默认 4 项 / 480 tokens，可用 `autoMaxItems`（1..10）与 `autoMaxTokens`（320..1024）调整；只影响自动注入，预览仍为 3 项 / 320 tokens，`memory_search` 仍为 10 项 / 5120 tokens、单项 480。

“继续”“按刚才方案”等有限续接语，可以从当前同一 session 的规范用户事件向前找有效任务锚点。候选须同工作区、可验证且没有取消/重置等断点；side/继承对话、引用/代码、缺源事件、显式新问题不借别的任务补锚点。查找有条数与长度预算，不能证明就用原问题。锚点只是查询提示，不是新指令、权限或提取来源。

词法扩展仅有一小组版本化中英别名，例如 build/构建、timeout/超时。原词和别名候选独立，原词优先；代码、路径、flags和身份赋值不扩成权限/方法条件。它不是通用同义改写、向量检索或额外模型检索。

方法和 case 在当前范围内先做资格核验与相关性排序，避免只看最新100条而漏掉较早相关项。扫描/异步条件核验有 deadline，受限结果必须标 limited，不能把 partial 无匹配说成完整全库零命中。自动方法引用最多1条，且须重验审核、内容版本、Host权限、范围和原生条件；case 仅提供历史过程。

| 读取/处理                       | 保留的预算边界                                                                                                              |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 自动事实/方法参考               | 总4项、480 tokens（可经 autoMaxItems/autoMaxTokens 调整），最多1条方法                                                      |
| 主动事实搜索                    | 总10项、5120 tokens，单项480 tokens                                                                                         |
| case 搜索                       | 总3项、1500 tokens；预算包含实际引用块                                                                                      |
| 事实提取每处理范围              | 初始范围最多3次，同一固定失败恢复范围最多额外3次；各阶段及失败尝试共用对应 operationId 槽，跨 job/重领/重启不重置；单次60秒 |
| recall trace / request metadata | 8KiB；只裁诊断/来源 metadata，不能丢掉已选身份后假称完整                                                                    |

方法仍沿用 Item 的 memory trace；新 case 用 v2、recordType=case、caseSelected 和 caseReferences 保存 candidate 内容版本/记录修订及引用 hash，不伪造 MemoryItem。旧 v1 仍可读。queryRef 可保留 anchorEventId，queryPolicyVersion/hash 只作 metadata，查询和记忆正文不写入 trace。

请求事实对照 Provider 实际 prepared 正文的整块与逐条 hash；marker 或同名 toolCallId 不够。跨 Run 的 toolCallId 冲突无法唯一匹配时为 unrecorded，不选最近一条。执行页核对真实 candidate/Item 的当前修订、删除和源事件可读性；删除后案例及来源链接不可用，修订后不继续宣称旧来源当前可用。selected、prepared、响应已观测都不代表 adopted 或 verified。

## 缓存与单一本地词法索引

候选缓存只保存 ID/version 窗口，不保存最终正文 block 或授权结论。每 Builder 独立 LRU，最多64个 key、50,000个窗口身份引用、60秒 TTL；命中仍重读 Item、重验方法条件并重做排序/预算/trace。key 包含 workspace、设置版本、信号、模式、预算、方法资格和 Store revision；build 前后围栏遇并发写入最多重做一次，再冲突返回安全空结果/trace unavailable。生产 Store 已通过独立持久 revision 接线，候选内容与设置/资格变更可使缓存失效；旧 Store 缺该可选能力时仍自动禁用，不能假定 TTL 足以防止跨连接修改或删除。

索引是同一 SQLite 的 path/token/CJK posting，复用原词法与分数，不使用默认 FTS 分词或向量库。写/删/归档在原事务中清旧 posting、标记 dirty；查询以当前 scope/lifecycle JOIN 并同步 flush，最多命中项再做原评分复核。未知 query 形态、缺表/损坏/写入失败或复核不符，显式回退原扫描，不能吞成权威无命中。DDL/迁移、Store revision 与生产查询接线均由 storage 单一所有者实现；正常打开不重建健康索引。

性能必须分完整 cold、首次不同 query 与重复 query。正式生产候选 `2a8be62f31cd128fc1f9955cbf6d88d6808cae78`（Schema v20）在本机 macOS arm64/Node 26.7.0、同一固定合成 fixture 上，直接使用默认生产 Store/Builder 测量，没有外部 revision/index wrapper，也没有提前建好索引：

| 合成 facts | 完整 cold | 首次40个不同query正文 p95 | 首次40个完整build p95 | 全部200个完整build p95 | 逻辑库大小 |
| ---------: | --------: | ------------------------: | --------------------: | ---------------------: | ---------: |
|         1k |  211.52ms |                   32.21ms |               79.45ms |                70.92ms |    8.77MiB |
|        10k |    1.400s |                   91.91ms |              135.22ms |                85.10ms |   82.50MiB |
|        50k |    7.330s |                  409.63ms |              454.85ms |                74.53ms |  408.72MiB |

10k/50k首次正文检索 p95 达到主方案纯检索100/500ms目标；10k完整 Builder p95 约135ms，不能声称完整链路也达到100ms。全部200次指标包含160次重复 query，不能冒充首次发现性能。后160次重复 query 没有再调用 contentSearch；旧全正文评分循环扫描数均为0，不代表索引不访问 SQL 或不复核原文。真实写/删后的下一次 build 均重新调用 contentSearch 1次，新增可见、删除不可见。

50k完整首次读取仍需约7.330秒，其中 contentSearch（含当场 dirty flush、查询及等待）约7.222秒，不能把该值说成精确纯初建时间。同步初建会阻塞召回并持有写事务，其他连接可能遇 busy timeout；这是已知的一次性成本。50k旧基准库约231.36MiB，生产索引候选约408.72MiB，空间开销明显。测量末尾 WAL 为0不等于测过 WAL 峰值；50k峰值 RSS约350.20MiB，包含 seed、tokenizer及整个进程，不是缓存/索引净内存。

Schema v19 候选 `21b0bb0b` 的测量与早期 wrapper 约16秒初建只留作历史对照，不替代当前 v20 结果；计时与库大小波动也不能归因为预算表带来优化。此次正式测量是本机、固定语料的一次采样，不外推其他机器或真实用户分布；达到既定目标后不继续增加索引或调参。本轮 v20 已按相同 fixture 完成必要生产复测，不以性能达标替代模型行为验收。

基准入口见 [scripts/eval/README.md](../../scripts/eval/README.md)，默认不调用模型或用户库。本轮交付 `performance/final-production.md`、`final-production-v20-2a8be62f.json` 与对应源码 SHA256 文件保留测量候选、全部样本、fixture/query hash、写删失效和限制；旧基准为 `baseline-6859241a.json`。

## 验收入口与仍然存在的边界

- [无损重复回归](../../tests/integration/memory/atomic-memory-consolidation.test.ts)、[新写入PII回归](../../tests/integration/memory/atomic-memory-pii-admission.test.ts)。
- [续接查询](../../tests/integration/memory/memory-recall-query.test.ts)、[候选覆盖](../../tests/integration/memory/recall-coverage-improvements.test.ts)、[case trace](../../tests/integration/memory/case-recall-trace.test.ts)、[Host接线](../../tests/integration/memory/case-recall-host.test.ts)。
- [跨登记workspace恢复与屏障](../../tests/integration/memory/atomic-memory-recovery-host.test.ts)：未到期待办、租约、撤权、删除及关停矩阵已通过；预算槽及恢复的同候选验证范围见交付验收记录。
- [候选缓存](../../tests/integration/memory/recall-candidate-cache.test.ts)、[索引等价性](../../tests/integration/memory/memory-content-index.test.ts)；已接线生产路径，并有 v20 同语料正式测量，原始样本和限制见交付性能记录。
- [受控真实模型脚本](../../tests/e2e/memory-remediation.real-llm.test.ts)：需显式开关和候选 SHA，范围有限；同候选结果见交付验收记录。默认 skip 不是通过，有限脚本也不等于自然学习/全意图质量证明。

本轮不引入语义检索、无限重试、任意目录发现、成功任务全自动反思、新的整库内容版本系统或实际用户库批量改写。日期、引文、规则和准入降低错误风险，仍不能保证模型概括完全正确；词法召回可能漏掉大幅同义改写。恢复可靠性、真实模型行为与性能分别验收，不能用其中一项替代其他项。
