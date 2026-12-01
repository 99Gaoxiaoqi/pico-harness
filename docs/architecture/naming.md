# 命名规则（GOV-30）

> 适用：`packages/*/src`、`apps/*/src`、`scripts/`、`tests/`。
> 本文是 P5（Locality of Change）的可执行约定；门禁见
> `tests/integration/engineering/naming-contract.test.ts`。历史偏离记录见
> [`deviation-list.md`](./deviation-list.md) DEV-13/14/15。

## 1. 目录名表达业务域

目录名回答「这里改变时谁会受影响」，而不是「这里放的是哪种技术角色」。

- 禁止把互不相关的概念塞进同一个技术角色目录（如历史上的 `input/`：同时承载用户配置、
  文档解析与 Prompt 装配）。
- 同一目录下的文件应共享一个业务域；跨域组合应显式拆成子目录，而不是靠文件名前缀兜底。
- 不追求全仓目录迁移；只处理已证明边界稳定的高混淆目录。

当前 `packages/pico-host/src/` 的输入装配按域拆分：

| 目录         | 业务域                                        |
| ------------ | --------------------------------------------- |
| `config/`    | 用户/项目配置、生效配置、会话设置、项目初始化 |
| `documents/` | 文档/表格附件解析与查询                       |
| `prompt/`    | Mention、上下文附件、Prompt 与激活渲染        |

## 2. 文件名必须带域

- 禁止新增裸名文件：`types.ts`、`values.ts`、`utils.ts`、`helpers.ts`。
- 类型与纯值工具使用 `<domain>-types.ts` / `<domain>-values.ts`：
  - `hooks/hook-types.ts`
  - `process-sandbox/sandbox-types.ts`
  - `code-intelligence/code-intelligence-types.ts`
  - `renderer/conversation/conversation-types.ts`
  - `renderer/workbar/workbar-types.ts`
  - `renderer/runtime-projections/projection-values.ts`
- 文件名与其导出子路径一致；重命名后同步删除旧路径，不保留 re-export 或别名。

## 3. 前缀只表达所有者

- `desktop-`：Desktop RPC/协议适配层（Desktop main/preload 对宿主协议的所有权）。
- `product-`：产品装配适配层（`@pico/pico-host` 面向具体产品的入口）。
- `runtime-`：与产品无关的 `@pico/runtime` 契约/实现。
- 禁止用 `common-`、`shared-`、`misc-` 掩盖归属；无法归属说明边界未想清。

前缀不是分类标签：只有需要表达「这段代码归谁所有」时才加。

## 4. 包名

- 包名为 `@pico/<domain>`；不新增 `@pico/pico-*`。
- `@pico/pico-host` 是历史例外，改名影响所有 import 与发行包，收益低；**记录但不重命名**
  （DEV-15）。

## 5. 门禁

`naming-contract.test.ts` 在以下情况失败：

1. `packages`、`apps`、`scripts`、`tests` 下出现裸 `types/values/utils/helpers` 文件。
2. 重新出现 `packages/pico-host/src/input/` 杂物目录。
3. `packages/*/package.json` 新增 `@pico/pico-*` 包前缀。

规则变更时先更新本文，再改门禁。
