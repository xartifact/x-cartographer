# 工作空间与产品族 —— 实现契约（并行接口，钉死不再改）

> 2026-11-09。设计权威 `docs/design/workspaces-and-product-families.md`（用户批准，`human_asserted`）；
> 本文把设计钉成并行接口形状，推导为 `agent_inferred`。板：US-479 / 后端 TASK-1416。
> **本文键名即最终键名**；改名须修订本文并通知 web/CLI/QA。
> 生态角色**复用 `metadata.tags`**（唯一来源），不新增列、不加顶层冗余字段。

## 1. scope 与错误

- header：`X-Workspace-Id`（`@x-cartographer/shared` 导出 `WORKSPACE_HEADER`）= 本次请求内容 scope。
  不是权限、不是租户（单用户逻辑隔离，不声称 RBAC）。CLI 优先级：`--workspace` > `XCART_WORKSPACE_ID`
  （规范名，唯一，无别名）> 按 server 的配置。
- **不存在 `scope=all` / 默认全量**。缺 scope → `400`，体内不含任何业务数据。
- 豁免入口（不需要 header，且不读任何空间数据）：`GET /health`、`GET /health/ready`、`GET /metrics`、
  `/api/workspaces` 全部方法（发现 + 管理）、`/api/settings/token`。**Family 不豁免**：`/api/product-families` 每个方法都需 scope。

错误体（新端点一律）：`{"error":{"code":"…","message":"…", …}}`。既有端点的旧错误体保持不变。

| code | HTTP | 语义 |
|---|---|---|
| `workspace_required` | 400 | 缺 header / 空值 |
| `workspace_not_found` | 404 | 空间不存在 |
| `workspace_archived` | 403 | 空间归档，任何写操作 |
| `workspace_mismatch` | 403 | 目标实体不属请求空间；**正文不含外域字段** |
| `workspace_immutable` | 400 | PATCH product 试图改 `workspaceId`（换空间只能走迁移） |
| `workspace_name_taken` | 409 | 空间重名 |
| `workspace_not_empty` | 409 | 删空间时仍有族或产品 |
| `workspace_last_active` | 409 | 归档/删除会导致无 active 空间 |
| `family_workspace_mismatch` | 400 | `familyId` 属别空间或不存在 |
| `family_archived` | 409 | 向归档族新增成员 |
| `family_not_empty` | 409 | 删仍有成员的族 |
| `family_name_taken` | 409 | 同空间族重名 |
| `workspace_migration_blocked` | 409 | 预检/提交有阻断，`blockers[]` 在 `error` 内 |

**能力握手（唯一判据）**：客户端一律通过无 scope 的 `GET /api/workspaces` 确认网关是否支持
workspace，**不得**用「某条业务响应体内是否含 `workspace_id`」判断——合法响应可以只有
`{id,name,status,…}`、`{success:true}` 或不含该键（task/story 写回就是）。判据：

- 200 且 body 是数组、每项都有 `id`（`WorkspaceJson` 形状，`count` 键缺省也接受）→ supported；
- `200 + null`、404/405、非 JSON / HTML 回退、非数组、元素缺 `id` → `workspace_scope_unsupported`；
- 该结论按 **server 身份（base URL）缓存到会话结束**（同一 server 不重复握手）；
- 握手失败时业务入口一律禁用，**绝不**降级为无 scope 请求、不重试；
- 首次业务访问前必须先完成握手；`OPTIONS` 预检不需要 header，服务端需在 CORS
  `allowedHeaders` 中包含 `X-Workspace-Id`。

发现/管理 `workspace` 与握手本身是允许无 scope 的唯一 API 面；family 始终需要 scope。

## 2. 响应形状（snake_case）

```ts
// GET /api/workspaces → WorkspaceJson[]（按 created_at 升序）；PENDING_WORKSPACE_ID = "WS-000"
interface WorkspaceJson { id: string; name: string; note: string;
  status: 'active' | 'archived'; archived_at: string | null;
  provenance: 'human_asserted' | 'agent_inferred' | 'imported';
  created_at: string; updated_at: string;
  product_count: number; family_count: number; }   // 计数键就是 *_count

interface ProductFamilyJson { id: string /* FAM-### */; workspace_id: string; name: string; note: string;
  status: 'active' | 'archived'; archived_at: string | null; provenance: ...;
  created_at: string; updated_at: string; product_count: number; }

// 产品响应新增三键（读路径总返回）
{ ...既有, workspace_id: string, family_id: string | null, family_name: string | null }
```

## 3. 端点（body = camelCase）

**Workspace（无 scope）**

| 方法 | 路径 | body | 说明 |
|---|---|---|---|
| GET | `/api/workspaces` | — | 全部空间 + 计数 |
| POST | `/api/workspaces` | `{name, note?, provenance?}` | 201 `{success:true,id}` |
| GET | `/api/workspaces/:id` | — | 未知 → `200 + null` |
| PATCH | `/api/workspaces/:id` | `{name?, note?, provenance?}` | 改名/备注，��改状态 |
| POST | `/api/workspaces/:id/archive` \| `/restore` | `{}` | 整空间只读 / 解归档 |
| DELETE | `/api/workspaces/:id` | — | 仅空空间且非最后 active |

**Family（始终需 scope）**

| 方法 | 路径 | body | 说明 |
|---|---|---|---|
| GET | `/api/product-families` | — | 当前空间的族；`?includeArchived=true` 才含归档；**不用 `?workspaceId=`**（scope 走 header） |
| POST | `/api/product-families` | `{name, note?, provenance?}` | 空间取自 header |
| GET | `/api/product-families/:id` | — | 跨空间 → `200 + null` |
| PATCH | `/api/product-families/:id` | `{name?, note?}` | 跨空间 → 403 |
| POST | `/api/product-families/:id/archive` \| `/restore` | `{}` | 归档保成员、禁新增、可移出 |
| DELETE | `/api/product-families/:id` | — | 仅无成员 |

**Product 归属写入**

- `POST /api/products`：可带 `workspaceId`（必须等于 header，否则 400 `workspace_mismatch`）、
  `familyId`（须同空间且 active）。都不带时取 header / 未归族。
- `PATCH /api/products/:id`：`familyId: string | null`（`null` = 移出族 → `family_id = NULL`）。
  带 `workspaceId` → 400 `workspace_immutable`。指向归档族 → 409 `family_archived`；移出（`null`）始终允许。
- `GET /api/products`、`/search`、`/profile-directory`：**都必须 header**，只返回本空间。缺 → 400。
- `GET /api/products/:id`、`/:id/consumers`：跨空间 → `200 + null`。

**迁移预检**（只读）`GET /api/products/:id/transfer-preflight?targetWorkspaceId=WS-002`

```ts
{ product_id, source_workspace_id, target_workspace_id, allowed: boolean,
  blockers: Array<{ code: 'cross_workspace_relationship' | 'cross_workspace_dependency'
      | 'target_workspace_not_found' | 'target_workspace_archived' | 'target_family_invalid'
      | 'product_not_found' | 'same_workspace' | 'incomplete_closure';
    message: string /* 可读，不含外域字段值 */;
    entity_type: 'product_relationship' | 'dev_task' | 'product'; entity_id: string }>,
  closure: { product_ids: string[]; complete: boolean },
  relationships: { total: number; by_status: {active:number;planned:number;retired:number};
    internal: Array<{id,kind,status,consumer_product_id,provider_product_id}>;
    cross_workspace: Array<{id,kind,status,counterpart_product_id}> },
  dependencies: { upstream: Array<{task_id,product_id,status}>;
    downstream: Array<{task_id,product_id,status}>;
    cross_workspace: Array<{task_id,counter_task_id,direction:'upstream'|'downstream',counterpart_product_id}> },
  counts: { user_activities, user_tasks, stories, dev_tasks, milestones, adrs, system_modules, status_changes },
  profile: { english_name: string; chinese_name: string; naming_rationale: string; tech_stack: string[] },
  generated_at: string }
```

覆盖：**所有状态**关系（active/planned/retired）与**正反向全状态**任务依赖；退役关系仍是历史端点。

**迁移提交**（单事务、原子闭包）`POST /api/product-transfers`

```ts
// body
{ productIds: string[]   // 必须**恰好等于**服务端重算的闭包：少 → 409；多 → 400
  targetWorkspaceId: string
  familyId: string | null }  // 目标族须属目标空间；null = 目标空间未归族
// 200
{ success: true, moved_product_ids: string[], target_workspace_id: string,
  updated: { products: number, status_changes: number, relationship_events: number } }
// 409 workspace_migration_blocked → error.blockers[]（'incomplete_closure' 的 message 列缺的 ID）
// 400 workspace_migration_scope_error → 传入闭包外的产品 ID（不做「忽略多余」的静默裁剪）
```

**闭包定义（钉死）**：从待迁移产品出发，沿所有状态的产品关系**双向**、沿 DevTask 依赖**正向与反向**
（跨产品时）递归可达的**同空间**产品集合（含自身）。即 A–B、B–C 时迁 A 必须同时迁 B 与 C；
`closure.complete` 表示递归是否收敛（有环也算收敛，收敛即可完整枚举）。任一可达对端的产品**留在原空间**
→ 阻断（该对端本来就在闭包里，缺它即 `incomplete_closure`）。预检与提交用同一解析函数。

- 事务内重新解析闭包/关系/依赖；与请求不一致或新阻断 → 全量回滚，**绝不部分迁移**。
  并发窗口内新增跨空间引用 → 409，`blockers[].code = 'closure_changed'`（message 列新增引用 ID）。
- 源族不随产品迁移：产品 `family_id` 置目标族或 `NULL`，原族留源空间。
- 迁移后 ID、故事/任务/版本/ADR、profile、证据正文全部不变；同一事务内只改
  `products.workspace_id`（+`family_id`）与 `evidence_scope_index.workspace_id`（投影表，不碰证据表）。
- 效果上会让源空间变空的场景不特殊处理：空间删除另有「必须为空」与「至少留一个 active」两条谓词。

## 4. 全链 scope（不是中间件验 header 就完事）

products → `products.workspace_id`；activities/user_tasks/stories → 父链到 product；dev-tasks（`/all`、`/next`、
`/active`、claim、status）→ 双锚定（`story→activity→product` 或 `product_id`，冲突即阻断）；milestones/adr
（含 `:id/review`、`/current`、`/as-of-milestone`）→ product；system-modules → 复合键 `(productId, slug)`；
product-relationships → 两端同空间；status-changes/trace/ctx → 证据与入口实体的空间；统计/profile-directory/
并行板/consumers → 只聚合本空间。新请求的父 ID 必须先校验属当前 scope。批量：任一项越界 → 整批失败。

## 5. 证据归属（append-only 原表 + 独立 scope 投影表）

**原证据表一行都不 UPDATE**（`status_changes`、`product_relationship_events` 是 append-only；
`domain-model.md` §5「Evidence never rewritten」）。scope 归属放在**独立技术投影表**，
它是可重建的读索引，不是领域实体，也不是证据的第二份真相。

```sql
CREATE TABLE evidence_scope_index (
  ledger_kind text NOT NULL,          -- 'status_change' | 'relationship_event'
  evidence_id text NOT NULL,          -- 证据行自身 id（两账本序号各自独立，故必须带 ledger_kind）
  workspace_id text,                  -- NULL = 无法解析 → fail-closed 不可见
  owner_product_id text,              -- 解析出的归属产品（模块复合键的产品半边）
  owner_module_slug text,             -- 模块 slug（复合键另一半；其他实体为 NULL）
  resolved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ledger_kind, evidence_id)
);
CREATE INDEX evidence_scope_index_scope_idx ON evidence_scope_index (workspace_id, ledger_kind);
```

- **新证据**：写证据的同一事务内追加一行投影。解析不出 owner → 应用层拒绝写入
  （400 `unresolvable_evidence_owner`），故新行投影一定非空。
- **旧证据**：迁移只 INSERT 投影（`ON CONFLICT DO NOTHING`），**绝不 UPDATE 证据表任何列**
  （连正文快照也不碰）。解析失败 → 插一行 `workspace_id = NULL`，不可见且不猜归属。
- **迁移产品**：同事务只 UPDATE 投影的 `workspace_id`（投影可变 = 它是索引，不是证据）。
- **产品删除**：`owner_product_id` 是普通列（无 FK、不级联）；产品没了投影留**墓碑归属**，
  证据仍在原空间可读（见 §5.1）。
- **空间删除**：只允许删空空间（无产品、无族），且不能删掉最后一个 active 空间。
  删除前在同一事务内把该空间自身的索引行 `workspace_id` 置 **NULL**（明确变成「不可解析」），
  **证据正文一行不动**。这样不会留下指向不存在空间的悬空归属；按 §5.1，这些历史此后
  在任何空间都不可见（fail-closed），但索引行与正文都完整保留、不删不猜。
  不采用「有证据就拒绝删除」：空间自身的变更账本天然存在，那会让空空间永远删不掉。

解析（写入时与迁移回填共用同一函数）：`product` 自身；`story/task/milestone/adr/user_activity/
user_task` 走真实父链；`system_module` 用 `(product_id, slug)` 复合键（仅凭 slug 永不解析）；
`product_relationship` 两端产品（两端必须同空间）；`workspace`/`product_family` 自身即根。

### 5.1 可见性规则（唯一口径，覆盖 history / trace / ctx / 统计）

判据是「**能否证明它属于当前 scope**」，不是「实体是否还在」：

| 索引状态 | 当前 scope = 归属空间 | 其他空间 |
|---|---|---|
| `workspace_id = A`（含墓碑：`owner_product_id` 指向已删产品） | **可见**（归属可证） | 不可见 |
| `workspace_id IS NULL`（无法解析：实体已删且无线索、模块缺产品键或有歧义） | **不可见** | 不可见 |

- 读路径一律 join 投影表并过滤 `workspace_id = <scope>`：**NULL 行不出现在任何响应里**，
  包括带 `entityId` 的单实体 history（无例外）。
- 实体已删但墓碑归属可证 → 原空间仍能读到该历史。这是「证据永不丢失」的执行形态：
  删除产品不销毁它留下的决策痕迹，只是别的空间看不到。
- 不改写正文、不补数据、不删除条目；墓碑与 NULL 都保留索引行。

## 6. 归档与存量迁移

- Workspace 归档：整空间只读（业务写 403 `workspace_archived`），可解归档，非空不可删，至少留一个 active。
  **读路径不受影响**（列表/详情/search/profile-directory/history/trace/ctx/consumers/统计）。
  归档空间内被拒的写（逐条 403 `workspace_archived`）：产品 create/PATCH/DELETE；活动/用户任务/故事
  create+PATCH+DELETE；DevTask create/PATCH/DELETE/claim/status；milestone create/PATCH/DELETE；
  ADR create/status/review 写；module PUT/PATCH/DELETE；relationship create/PATCH/retire；
  status-changes create/ratify；族 create/PATCH/archive/restore/DELETE；产品加入/移出族；
  以及**以该空间为迁移目标**的 transfer 提交。
- Family 归档：保留成员 `family_id` 与历史；**「新增成员」= 该产品 `family_id` 原本不是这个族**
  （从 NULL 或其他族移入才拒绝，409 `family_archived`）；已在族内重复提交同一 `familyId` 幂等成功；
  移出（`familyId: null`）始终允许；产品其他字段仍可编辑。
- `/metrics` 豁免仅指运维指标，不承载任何业务行数据。

## 7. 并发与测试口径（QA 断言用）

- **workspace 集合串行化**：删除/归档/恢复在同一事务内先取
  `pg_advisory_xact_lock(hashtext('xcart.workspace_lifecycle'))`（常量
  `WORKSPACE_LIFECYCLE_LOCK_KEY_SQL`），再判定「非空」与「至少一个 active」，故并发只能一个成功。
- **迁移加锁顺序**：`SELECT … FOR UPDATE` 按 `products.id` 升序锁闭包产品行 → 再锁相关
  `product_relationships` 行 → 再锁相关 `dev_tasks` 行。隔离级别 `REPEATABLE READ`。
- **双锚冲突**：`workspace_anchor_conflict`（409）覆盖两条来源——① 现行写路径（新建/改锚定任务时
  story 父链与 `product_id` 不落同一空间，可直接用 API 构造）；② 存量脏数据（迁移期发现）。
  测试造脏数据用直连 SQL（先停 gateway 或用独立临时库）：
  `UPDATE dev_tasks SET product_id='<B空间产品>' WHERE id='<任务，其 story 在A空间>'`。
- **证据不可变断言**：采集 `status_changes` 与 `product_relationship_events` 全行
  `(id, entity_id, entity_type, previous_status, new_status, reason, changed_by, changed_at, seq)`
  按 id 排序拼接取 md5，迁移前后必须完全一致；行数不变；只有 `evidence_scope_index` 行数变化。
- **墓碑归属判定**：索引行 `workspace_id IS NOT NULL AND owner_product_id` 指向已删产品 → 该证据
  不进入任何按实体/空间的普通查询（实体不存在），但归属可证；索引行 `workspace_id IS NULL` →
  未知归属，同样不可见。两者都不删除、不改写证据正文。
