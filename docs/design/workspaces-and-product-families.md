# 工作空间与产品族（Workspaces & Product Families）

> 状态：**已本地实施并验收（2026-11-09）**，未部署生产。
> 实现契约见 `docs/design/workspaces-implementation-contract.md`；
> 证据归属技术方案见 `docs/design/workspaces-evidence-scope-adr.md`；
> 迁移基线与对账口径见 `docs/design/workspaces-migration-baseline.md`。
> 配套静态原型 `apps/web/src/design-preview/workspaces-and-product-families/index.html`
> **仍只是设计材料**，不是实现证明——真实验收以 API 行为测试与浏览器实测为准。
>
> 来源：用户原话「设计一个产品族管理和工作空间功能，需要隔离工作和非工作内容以及其他分类」
> （`human_asserted`）。本文的架构推导、边界判定与迁移方案均为 `agent_inferred`。

## 0. 两个「工作空间」不要混

本文的 **Workspace 是用户侧的内容与上下文容器**（个人 / 工作 / 试验场这类）。
它与 `docs/design/domain-model.md` 里的领域分区 **正交**：

| 领域分区 | 含义 | 与本文 Workspace 的关系 |
|---|---|---|
| Constraint（约束） | Product / Activity / Story / ADR / Module 等低频决策对象 | Workspace 与 ProductFamily 本身**属于约束空间**，须带 `provenance` 与变更证据 |
| Work（工作） | DevTask 及其认领、状态流转 | DevTask 的高频流转**不因** Workspace 而变化；"工作"作为空间名只表示用户内容归属 |
| Evidence（证据） | StatusChange，append-only | 迁移/归档只追加证据，不改写历史 |

一句话：**本文的「工作」空间名 ≠ 领域模型里的 Work 分区**；前者是用户内容标签，后者是变更频率与写入规则的分区。

## 1. 目标与非目标

### 目标

1. **隔离边界**：工作与非工作内容在同一套工具里互不污染，覆盖**读写全链**与 Agent 上下文，
   而不只是界面分组。
2. **生态归属**：产品族表达「同一空间内哪些产品属于同一条生态/产品组合」。
3. **可迁移且不丢证据**：空间间移动不产生悬空引用，不丢 ID、历史、资料与关系。
4. **少语义、可自定义**：空间与族都由用户命名，不把「工作/个人/试验场」硬编码。

### 非目标（本期明确不做）

- 不做企业多租户、RBAC、用户成员管理。首期为**单用户逻辑隔离**，边界的意义是避免误读与误操作，
  **不承诺访问控制或保密隔离**（见 §6 token 策略）。
- 不做族嵌套，不做产品多归属。
- 不做跨 workspace 的自动关联推导、隐式搜索扩展或 context export 跨空间拼接。
- 不做「自动判定工作还是个人」。
- 不改既有关系语义（仍只有三种 kind），`tags` 仍不作为隔离边界。

## 2. 概念与信息架构

| 概念 | 定义 | 唯一性 |
|---|---|---|
| **Workspace** | 数据与 Agent 上下文的隔离边界；约束空间实体 | 名称同级唯一；可归档 |
| **ProductFamily** | workspace 内的生态归属，扁平不嵌套；**自身带 `workspace_id`** | 名在 workspace 内唯一；族只属一个 workspace |
| **Product** | 既有产品实体，新增 `workspace_id` 与可选 `family_id` | 唯一 workspace；0 或 1 个主族 |
| **tags** | 多维分类（领域/用途/技术） | 不参与隔离判定 |

层级：`Workspace → (ProductFamily | 未归族) → Product`。未归族是合法状态。

建议初始空间 `工作` / `个人` / `试验场` 仅是可改名、可删除的**命名建议**，系统不得按名做行为分支。

## 3. 数据语义与 scope 归属

### 3.1 只有 Product 是新增 scope 根

**在既有产品子树中**，只有 Product 需要新增 `workspace_id`；其余实体沿真实父链继承：

| 实体 | scope 来源 | 依据 |
|---|---|---|
| Product | **自身** `workspace_id`（新增） | 产品子树的根 |
| UserActivity | 经 `product_id` 继承 | 既有外键 |
| UserTask | 经 `activity_id → product_id` 继承 | 既有外键（两级） |
| UserStory | 经 `activity_id → product_id` 继承（**不是**直接 product 列） | 既有外键 |
| DevTask | **双锚定**：`story_id → activity → product`，或 `product_id`（模块锚定工程任务） | 两条路径都要落到同一 workspace，冲突即阻断 |
| Milestone / SystemModule / AdrRecord | 经 `product_id` 继承 | 既有外键 |
| ProductRelationship | 由两端产品决定 | 端点必须同 workspace（§4） |
| StatusChange | 经 `entity_type` + 实体归属解析，append-only | 见 §3.4（不能只凭 `entity_id` 继承） |

**新增实体另有显式 scope**：Workspace 自身是顶层；ProductFamily 必须有 `workspace_id`。

Workspace 与 ProductFamily 属于**约束空间**：写入须带 `provenance`，变更须留证据，
遵循 `domain-model.md` §3，不因「只是分类」而免除。

### 3.2 关系与依赖的空间约束

- 同 workspace 内：允许跨族建立关系（生态协作的真实形态）。
- 跨 workspace：**首期禁止**建立 `ProductRelationship`、跨空间 `DevTask.dependencies`、
  隐式搜索扩展、跨空间 context export。
- 关系身份（两端）创建后不可变；**「删除或退役关系」不能作为解决历史跨域的手段**（历史仍跨域）。

### 3.3 归档语义（默认定死，不留待确认）

| 对象 | 归档后行为 |
|---|---|
| **Family 归档** | 保留产品的 `family_id` 归属标签与历史；**不**把成员自动改成未归族；**禁止新增成员**；允许显式移出；产品本身仍可正常管理（族只是分类） |
| **Workspace 归档** | 整空间只读；可解归档；**非空不可删除** |
| **Workspace 删除** | 仅当无族、无产品（空空间）才可删，且系统至少保留一个 active 空间 |

Evidence 永不重写、不随归档丢失。删除产品沿用既有 `ON DELETE RESTRICT`。

### 3.4 历史证据的 scope 解析（append-only，不改正文）

证据不能只靠 `entity_id` 继承 scope：`StatusChange` 的 `entity_id` 是**弱标识**，
不同 `entity_type` 的 ID 空间互不重叠，且模块等实体使用**复合标识**。

**解析规则**：

| entity_type | scope 解析路径 |
|---|---|
| `product` | `entity_id` 本身即产品 → 产品的 `workspace_id` |
| `story` / `task` / `milestone` / `adr` | 经各自到 Product 的真实父链（如 story → activity → product；草稿锚定任务 → product） |
| `user_activity` / `user_task` | 经 `activity/product` 父链 |
| `system_module` | **必须带 product 键**（`(product_id, id)` 复合标识）；仅凭 slug **不可**解析，属不可解析 → fail-closed |
| `product_relationship` | 关系表的**两端产品**；专用账本 `ProductRelationshipEvent` 同此规则 |
| `workspace` / `product_family` | 自身即 scope 根（workspace 用自身 id；族用自身 `workspace_id`） |

**fail-closed 语义**：

- 实体已删除、或归属无法唯一解析（含模块缺 product 键）→ 该历史条目**不进入任何跨域响应**；
  单空间历史查询可返回，但**不得**退回全局查表猜测归属。
- 历史正文（`previous` / `current` / `reason` 等快照）**永不改写**；无法解析只影响可见性，不做数据修补或删除。
- 专用账本 `ProductRelationshipEvent`、以及 workspace/family 自身的变更历史，都要走同一条解析路径，
  不能因为「在专用表」就绕过 scope。

**落地口径**：解析算法与必要的归属索引（例如为证据表补 `entity_type + workspace_id` 的解析索引或投影）
属实现方案，须在 **P1 的 ADR** 中写明；本文只定契约，不要求本期新增表。

## 4. 隔离契约（读写全链，不只是选择器）

隔离必须在**每一条读写路径**上成立。以下为强制契约，实现期须逐一有断言：

### 4.1 读

| 路径 | 契约 |
|---|---|
| `GET /api/products` | 必须带 `workspaceId`；**缺省 fail-closed 400**，不返回全量 |
| `GET /api/products/:id` | 跨空间返回 `200 + null`（沿用未知语义），不泄露存在性 |
| 搜索 | 默认限当前 workspace；不存在 `scope=all` 默认值 |
| 统计 / `profile-directory` | 只汇总当前 workspace；缺省 400 |
| 关系列表 / 矩阵 / `consumers` | 端点限定同 workspace；跨空间部分不参与聚合 |
| 并行板（active tasks） | 只聚合当前 workspace 的 DevTask |
| `context export` | **必须显式 workspace**；无则失败，绝不导出全部，也不按 product ID 反推 |
| history / trace（含关系事件、workspace/族变更历史） | 按 §3.4 解析：跨域条目不可见；实体已删除或不可解析时 fail-closed，不退回全局查表 |

### 4.2 写（create / PATCH / DELETE / claim / 批量）

| 操作 | 契约 |
|---|---|
| create | 必须显式 `workspaceId`；族须属同一 workspace |
| PATCH / DELETE | 目标必须属请求声明的 workspace；否则拒绝（不泄露外域内容，错误信息不含他人字段） |
| claim / status 流转 | DevTask 的归属 workspace 由父链解析；跨空间拒绝 |
| 批量操作 | 整批同一 workspace；任一不属则整批失败（不做部分成功） |
| 移动（迁移） | 见 §5.3 |

### 4.3 前端缓存与草稿

- 所有查询 key 含 `workspaceId`；`activeProductId` 按空间隔离。
- 切空间：清当前产品与相关缓存；**有未保存草稿或多个未完成请求时先阻断**，
  并对**陈旧响应**做丢弃（响应回来时空间已变 → 不写入状态）。
- 不存在「默认 all」。

## 5. 关键流程

### 5.1 空间切换
选择器在无产品时也可见。切换触发：重取列表/统计/族概览/并行板；清产品与缓存；
有草稿或未完成请求则弹确认。

### 5.2 族概览与产品紧凑表
族概览：族名、产品数、生态角色标签分布、最近变更。产品表沿用已交付五列
（英文名/中文名/命名思路/本质/技术栈 + 操作），并加「生态角色」列。

### 5.3 跨空间迁移预检（覆盖全状态，不只「未完成」）

预检须列出并判定：

1. **产品关系：所有状态（active / planned / retired）**——退役仍保留历史端点，不能当作不存在；
2. **DevTask 依赖：正反向**（该产品任务是别人的上游或下游），不限未完成状态；
3. 故事 / 任务 / 版本 / ADR：数量与是否被其他空间引用；
4. 状态证据：StatusChange 条数（只读展示）；
5. 资料：profile 三键、description、技术栈聚合（随 ADR 移动）。

**迁移判定（本期定死）**：任一关系的对端产品留在原空间 → **阻断**。
不提供「改端点」或「跨空间例外白名单」作为本期补丁。
可选路径只有一条：**一次性原子迁移整个引用闭包**（把对端产品一并迁入目标空间，同一事务）。

迁移单事务执行；不通过则不执行；执行后 ID 与历史不变。

### 5.4 存量迁移（27 产品）

1. **兜底**：全部存量产品进入自动创建的 `待归类` 空间，杜绝「无空间」产品。
2. **预览**：展示名称/族/关系数/任务数，并高亮建议分组（如「16 个已匹配生态产品」），
   建议**不自动落库**。
3. **显式选择**：用户勾选后移动；未选择的留在 `待归类`。

硬约束：不按产品名推断工作/个人；不丢 ID / StatusChange / profile / 关系端点。

## 6. Token 与权限（本期定死）

- 首期为**单用户**；既有 API Token **仍然覆盖全部空间**，不做收窄。
- 因此 token 在概念上必须**显式携带/选择 workspace scope**（CLI 与 Agent 调用都要显式传），
  目的是**避免误用别的空间的数据**，而**不是**访问控制。
- 不承诺保密隔离；多用户与限定范围的 token 属**另一阶段**，不作为本期的未决点抛回用户。

## 7. 分期与可观察 AC

**「隔离可用」的最小切片必须同时包含 server + CLI/context + 并行板 + 缓存**，否则 Agent 仍会串空间。

| 阶段 | 交付 | 可观察 AC |
|---|---|---|
| **P1 全链纵向切片** | workspace/family 实体（含 provenance 与变更证据）、Product scope、待归类兜底、**全部读写路径带 workspace**（含 history/trace 与专用账本）、CLI/context export/并行板/缓存 | 缺省列表 API 400；带 workspace 只返回本空间；跨空间 GET 200+null；跨空间 PATCH/DELETE/claim 被拒且不回显外域内容；未指定 workspace 的 export 失败；切空间后旧缓存不复用；**已删除/归属不可解析实体的历史不跨域泄露**（模块缺 product 键时同样 fail-closed） |
| **P2 族管理与分类** | 族创建/编辑/归档、产品加入移出族、tags/生态角色 | 族归档保留归属标签、禁新增成员、允许移出；产品仍可管理 |
| **P3 受控批量移动** | 迁移预检 UI 与原子闭包迁移 | 预检覆盖全状态关系与正反向依赖；任一外域对端阻断；原子迁移后无悬空引用 |

任一被标注「可用」的 Workspace 能力，都必须已具备 P1 的全链隔离。

## 8. 未决点（仅保留真正需用户后续选择的扩展）

1. **族是否支持跨空间只读组合视图**（当前禁止建立归属；若未来需要，只能做只读聚合）。
2. **tags 是否需要受控词表**（当前自由标签 + 建议值「生态角色」）。
3. **受控批量移动的范围**：是否需要跨空间「迁移向导」以外的场景（如整族搬迁）。

以上均不影响 P1–P3 的既定规则。

## 9. 与既有设计的关系

- 遵循 `docs/design/domain-model.md` 的约束/工作/证据分区、provenance 与 append-only 证据规则。
- 复用 `docs/design/product-portfolio.md` 的关系契约与 `profile-directory` 聚合，不新增第二套资料模型。
- 本文不采纳任何 ADR、不修改既有领域文档；进入实现应另立 ADR 并逐阶段验收。
