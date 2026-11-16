---
name: xcart-project-overview
description: 查询 X-Cartographer 产品整体结构与上下文。当 agent 需要了解有哪些产品、查看某个产品的活动/故事/版本布局、或导出产品全景 Markdown 供 LLM 评审/规划时使用。通过 xcart CLI 与 Gateway REST API 交互。
---

# X-Cartographer 产品全景

X-Cartographer 是一个 AI-Native 的研发需求与任务管理工具：以用户活动（activity，故事地图骨干）为单位组织用户故事（story），故事拆解为研发任务（dev task），并按版本（milestone）排期。概念权威定义见 `docs/design/domain-model.md`（域划分：约束/工作/证据）与 `docs/design/story-map-redesign.md`（实体语义）。

本 skill 教你**读取**产品全局信息并向外部 LLM 提供评审上下文。

## 命令

```bash
# 工作空间（隔离边界；docs/design/workspaces-implementation-contract.md）
xcart workspace list                     # 全部空间 + 计数；* 标出当前选择（免 scope）
xcart workspace use <id>                 # 为当前 server 持久选择（仅此命令写配置）
xcart workspace current                  # 当前生效 scope 及来源（flag/env/config）
xcart family list [--include-archived]   # 当前空间的产品族（需 scope）

xcart product list                       # 所有产品（id/name/description/活动数）
xcart project info --id <productId>      # 单个产品详情（含活动 + 版本）
xcart activity list --product <productId>    # 某产品的所有活动（journey 为 deprecated alias）
xcart milestone list --project <productId>   # 某产品的所有版本
xcart overview --project <productId>     # 产品总览：活动/故事/任务数、完成情况、状态分布、宪法计数
xcart context export <productId>         # 导出全景 Markdown（含技术宪法节 + 直接协作关系节）
xcart relation list [--product <id>] [--direction outgoing|incoming|both] [--status active|planned|retired|all]
                                         # 产品协作关系（能力供需）；缺省 active
xcart relation info <id>                 # 单条关系；未知 id 报可读错误
xcart product consumers <productId>      # 变更前复核：该产品作为提供方的直接使用方（active 分组、planned 单列、retired 不出现）
                                         # 一跳；同使用方多条关系归并但保留每条 ID/kind/name/basis；
                                         # JSON 保留 {product_id,depth:1,consumers[],planned_consumers[],note,queried_at}
xcart adr current --project <productId>  # 当前生效技术宪法全文（原则/技术栈/模块）——了解技术基线
xcart trace <story|module|adr> <id>       # 约束追溯链：意图→结构→规矩→实现（纯读）
xcart skill list | install [--dir <p>]    # 列出/安装 skills/*.SKILL.md 到 agent 目录
```

## 技术宪法纪律（先读后写）

实现/拆解前先执行 `xcart adr current --product <productId>`（或看 `xcart overview` 的 constitution 计数）确认架构约束；`[MUST]` 级原则直接约束本次实现方式。宪法未建立时（空数组）可建议负责人用 `xcart adr create` 沉淀首条决策。详见 skill `xcart-technical-constitution`。

## 前置条件

- X-Cartographer gateway 需在运行（默认 `http://localhost:8787`）。
- 认证：若 gateway 已启用 API Token，通过 `--token <token>` 或环境变量 `XCART_API_TOKEN` 提供；未配置 token 时免认证（本地开发）。
- 服务地址：优先写 `~/.config/xcart/config.toml` 的 `server = "<url>"`；`--server <url>` 可单次覆盖，其后才是环境变量 `XCART_API_URL` 与默认值。旧 `~/.config/xcart/config` 的 key=value 文件在首次运行时自动迁移为 TOML，旧文件保留。
- 输出：加 `--format json` 获得可解析 JSON（脚本/agent 解析推荐）；默认 table。

## 工作空间 scope（MUST，2026-11 起强制）

**每条业务命令都必须在工作空间内执行。** 解析顺序：`--workspace` > `XCART_WORKSPACE_ID` > 配置文件（按 server 分区）。

```bash
xcart workspace list                       # 先发现：拿到 workspace id
xcart workspace use WS-001                 # 为该 server 持久选择（用户主动命令才写配置）
xcart product list --workspace WS-001      # 或单次显式指定 / export XCART_WORKSPACE_ID=WS-001
```

- **没有 scope 就本地失败**，不会返回跨空间数据、不会按 product id 反推归属、也没有「全部空间」回退。看到 `需要工作空间 scope` 就按提示三选一，不要试图绕过。
- **旧网关**（不支持 workspace，`GET /api/workspaces` 404）会报 `workspace_scope_unsupported`。这是版本不支持：升级网关或换 `--server`，**不要**期待 CLI 在无 scope 下继续工作。
- **豁免范围的只有 workspace 管理命令**（list/info/create/use/current/rename/archive/restore/delete）。`family` 一律需要 scope。
- **切 server 不会沿用旧选择**：配置里的选择按 server URL 分区，换 server 后需重新 `workspace use`。
- **换归属空间只能走迁移**：`product update` 不能改 workspace（会本地拒绝）；用 `transfer preflight` → `transfer commit`（提交必须显式列出完整闭包）。

## 典型工作流

1. **发现产品**：`xcart product list` → 选中目标 `productId`。
2. **理解结构**：`xcart project info --id <id>` 查看活动布局；`xcart activity list` / `xcart milestone list` 加深。
3. **了解技术基线**：`xcart overview` 看宪法计数（`constitution.principles_count`/`must_principles_count`）→ 有原则时用 `xcart adr current --product <id>` 看全文；`[MUST]` 级直接约束后续实现。
4. **提供评审上下文**：`xcart context export <productId>`（Markdown）→ 直接粘贴给 LLM；导出内容已含技术宪法节与**直接协作关系节**（active / planned 分组，一跳，对端只给摘要），无需另外拼接。
5. **追溯某条约束的来龙去脉**：`xcart trace <story|module|adr> <id>` 输出四段链（意图→结构→规矩→实现）——比逐个命令拼装快，且是「这条需求被哪些约束管着、落在哪些模块、由哪些任务实现」的主路径。
6. **机械读取**：所有命令加 `--format json` 以 JSON 解析。
7. **协作关系（读）**：`xcart relation list --product <id>` 看本产品的能力供需（缺省 active；`--status all` 放开）；`xcart relation info <id>` 看单条用途与依据。导出给外部 LLM 时用 `context export`，`product_relationships` 已含一跳直接关系与对端摘要——**不要**再逐个产品递归导出，也不要因为列表为空就断言「无依赖」。

8. **变更前复核（提供方视角）**：改动共享库/服务/数据前，用 `xcart product consumers <productId>` 查「谁登记了使用我」。结果分 `consumers`（当前在使用）与 `planned_consumers`（计划采用，不属于当前使用方），retired 关系不出现；每个使用方列出全部命中关系（ID、类型、协作名称、依据、来源），这就是复核理由本身。
   - **只查一跳**：不推导传递影响，也不自动通知或创建任务；确需改动后，在各产品自己的故事地图里登记需求。
   - **空结果 = 登记范围内无匹配**，不是「无影响」：未登记的协作不在这套数据里，接口、版本与环境信息同样缺失。命令输出的 `note` 就是这个边界说明，转述时不要改写为「已确认无影响」。
   - 结果只是**候选复核对象**：语义裁决（这条依据是否仍然成立）由人或外部 Agent 完成，服务端只做已登记关系的确定性筛选。

## Agent 端到端交付顺序（MUST）

对需要落地的需求，Agent MUST 依次执行：**产品需求与现状 → 技术宪法/模块约束 → 活动与用户任务 → 带验收标准的用户故事 → 研发任务 → 实现验证 → 故事验收**。

- 产品层用 `project info` / `context export` 理解目标、既有故事和版本；不要在脱离产品上下文时直接创建研发任务。
- 架构层先读 `adr current`，并在影响范围不明时用 `module list` 确认模块目录；重大新决策才以 ADR 沉淀，不把普通代码质量检查写进技术宪法。
- 需求拆解交给 `xcart-story-breakdown`：活动和用户任务描述用户动作，故事携带可观察的 acceptance criteria 与 `affected_modules`。
- 执行与验收交给 `xcart-task-management`：每个任务动工前完成 preflight，用 `task claim` 通过原子认领门禁；验证实际改动后才完成 DevTask；仅在关联故事全部 acceptance criteria 已满足时将 Story 置为 `accepted`。

这是一套 Agent 工作流约束；其中依赖、引用合法性与 `task claim` 的原子条件由服务端校验，阅读架构/需求和执行验收仍须由 Agent 真实完成，不能用形式化状态变更替代。

> **保持本 skill 为最新**：skill 是 Agent 的唯一入口（P5），但副本可能落后于仓库源
> `skills/`。`xcart skill list` 查看已安装路径；`xcart skill install` 从源重新同步
> （默认装到 `~/.agents/skills`，`--dir <path>` 指定其他目录）。

## 维护协作关系（写）

```bash
xcart relation create --consumer <id> --provider <id> --kind uses_library|calls_service|consumes_data \
  --name <n> --basis <依据> --reason <r> [--description] [--status planned|active] [--provenance human_asserted|agent_inferred|imported]
xcart relation update <id> --expected-revision <n> --reason <r> [--description] [--basis] [--status active]
xcart relation retire <id> --expected-revision <n> --reason <r>
```

- **方向唯一**：消费者 → 提供者，表示能力依赖；数据/消息实际流向写进 `--description`。
- **kind 必须具体**：「集成」不是类型；机制不明时先不要登记，或只登记 `planned`。
- **状态与来源是两条轴**：新建缺省 `planned`；`--status active` 表示维护者声明当前在用，此时 `--basis` 必填。不要因为描述里有「已接入」就写 active，也不要自动把 `provenance` 当成审批状态。
- **幂等键**：写命令在**发送请求前**就往 stderr 打一行 `xcart idempotency_key=<key>`（`generated` = 本次生成，`explicit` = 你指定的）。响应丢失、连接中断、进程被取消时，stdout 不会有回执，但 key 已经在 stderr 里——**用它重试**（`--idempotency-key <key>`）。换新键会绕过幂等门禁、可能多落一条关系与事件。成功时 stdout 的 JSON 回执也带同名 `idempotency_key` 字段，值完全一致；stdout 不含任何提示行，可直接 `| jq`。
- **CAS**：update / retire 必带 `--expected-revision`。409 `revision_conflict` 时用 `relation info` 读回当前 `revision` 与内容，再决定是否重提。
- **无物理删除**：停止使用用 `retire`；引用过产品的端点产品无法删除（DELETE 返回 409 `product_referenced` + 引用关系 ID）。要「改错的身份」= 撤销后重建。
- 历史：`xcart status history <relationId>`；`--format json` 原样返回服务端记录（含 `action`/`revision`/`previous`/`current` 与其他实体的 snake_case 字段），不带 `--format` 的表格视图额外给出「修订号 + 前后变化」列。

## 效率提示（agent 用）

- `overview --format json` 返回结构化统计（`{ activities, stories, tasks, task_status, constitution, ... }`），单次 API 完成，**不要**逐个 story 拉 `task list` 凑统计。`constitution` 字段是宪法摘要计数（`principles_count`/`must_principles_count`/`tech_stack_count`/`modules_count`）——它只是**计数**，要看原则正文用 `xcart adr current`。
- `context export <id>` 默认输出 Markdown（`--format json` 得结构数据）；树内已含任务明细，无需再查 `task list`。Markdown 内含「技术宪法」节（技术栈/架构原则/模块目录），JSON 的 `constitution` 字段是三者的完整内容——因此导出的上下文**自带架构基线**，给 LLM 评审时不必另外附 ADR。
- `project list` 的 description 截断至 60 字；查全量描述用 `project info --id`。

## 排期评估（AI-Native 研发工时）

- 本项目 `estimation` / 排期统计的单位 = **AI-Native 研发工时（小时）**：按 coding agent 执行评估，**不是**人工人天/人月排期。
- 报告排期/容量时以 agent 口径解读数字：如某版本估算 40h，指 coding agent 的工作量，交付时长远小于人工排期。
- 参照基准（agent 实际执行经验）：
  - 简单任务 2-3h → 10-15 分钟
  - 中等任务 5-8h → 20-30 分钟
  - 复杂任务 13h+ → 40-60 分钟
  - 完整模块 → 1-2 小时
- 向 LLM 提供评审上下文时，指出估算基于 AI-Native 工作流评估，避免误读为人力排期。

## 版本目标写作纪律（milestone.goal 必须 SMART）

版本目标是**可判定是否达成**的承诺，不是愿望清单。评审/新建版本时按此把关：

| ✅ 正例 | ❌ 反例 | 问题 |
|---|---|---|
| 各旅程核心能力落地：故事地图、任务管理、排期、CLI/API 集成 | 把产品做得更好用 | 无法判定达成 |
| 第三方可开发插件：共享打包预设、开发文档、运行时装卸载与 HMR | 完善插件生态 | 无边界（"完善"没有终点） |
| 进行中功能收尾 + 新流程需求：筛选/状态历史/文档/任务排期视图 | 提升系统质量 | 不可验收 |

判据：**看到 goal 能否写出退出信号**（"满足什么条件算完成"）。写不出就重写 goal。

配套指标：`xcart overview --format json` 的 `milestone_predictability` 给出每版本
planned vs done（故事数 + 估算工时，cancelled 已剔除）——**目标是承诺、比值是兑现情况**，
两者一起看才能校准后续版本规划（US-112 PI 可预测性）。

## 输出契约（--format json 片段）

`project list` → `[{ "id", "name", "description"(截断), "activities" }]`
`overview` → `{ "project_id", "name", "activities", "stories", "done_stories", "tasks", "done_tasks", "task_status", "story_status", "constitution": { "tech_stack_count", "principles_count", "must_principles_count", "modules_count" } }`
`context export`：默认 Markdown（含技术宪法节 + 直接协作关系节）；`--format json` → `{ "product"(精简), "milestones", "constitution"(完整:{tech_stack,architecture_principles,modules}), "activities"(树含故事任务), "product_relationships"(active+planned 扁平), "product_relationship_scope"({statuses,depth,note,queried_at}) }`
`relation list` → `[{ "id", "consumer", "provider", "kind", "name", "status", "provenance", "revision" }]`（consumer/provider 为对端摘要名称）
`product consumers` → `{ "product_id", "depth": 1, "consumers": [{ "product": {"id","name"}, "relationships": [{ "id", "kind", "name", "basis", "provenance", "status", ... }] }], "planned_consumers": [同形], "note", "queried_at" }`；未知产品 → `null`（CLI 报可读错误并退出非 0）


## Agent 效率提示（数据统计与解析）

- 统计用 `overview --format json`（一次 API 完成，**不要**逐 story 拉 task list 凑数——树内含完整任务明细）
- 解析 CLI 输出优先用 **jq**（1 行指令、失败面窄），不要写 python/node 内联脚本：
  ```bash
  xcart project list --format json | jq -r '.[] | "\(.id) \(.name)"'
  ```
- 复杂多步转换才用脚本，且写成文件而非内联 heredoc
- 评测依据与数据：`tools/bench-parse.ts`（可重跑）+ 结论见 `docs/cli-agent-usage.md`
