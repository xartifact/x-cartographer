/**
 * 内容 scope（工作空间）解析 —— 全链读写的唯一判定入口
 *
 * 设计：docs/design/workspaces-and-product-families.md §3.1/§3.4；
 * 接口契约：docs/design/workspaces-implementation-contract.md §4/§5。
 *
 * 只有 **Product 是新增 scope 根**。其余实体沿真实父链继承：
 *
 *   Product ─ workspace_id（自身）
 *   UserActivity ─ product_id
 *   UserTask ─ activity_id → product_id
 *   UserStory ─ activity_id → product_id（不是直接 product 列）
 *   DevTask ─ 双锚定：story_id → activity → product，或 product_id；两条路径必须落同一空间
 *   Milestone / AdrRecord / SystemModule ─ product_id（模块另需 slug 复合键）
 *   ProductRelationship ─ 两端产品（必须同空间）
 *   StatusChange / ProductRelationshipEvent ─ 证据，经实体归属解析 → evidence_scope_index
 *
 * 为什么集中在一处：隔离是「每条路径都成立」的契约。若各路由各自写一份 join，
 * 漏一条就是数据越界，而漏的地方不会报错——它只会安静地返回别空间的数据。
 *
 * 失败一律 fail-closed：解析不出归属就当作「不属于本空间」，绝不退回全局查表猜测。
 * 唯一的例外是显式的全局入口（工作空间发现/管理、health、settings token），
 * 它们由路由层白名单声明，不经过本模块。
 */

import { and, eq, sql } from "drizzle-orm";
import type { DbInstance } from "../db/client";
import { ensureDb } from "../db/client";
import { products } from "../db/schema/products";
import { userActivities } from "../db/schema/user-activities";
import { userTasks } from "../db/schema/user-tasks";
import { userStories } from "../db/schema/user-stories";
import { devTasks } from "../db/schema/dev-tasks";
import { milestones } from "../db/schema/milestones";
import { adrRecords } from "../db/schema/adr-records";
import { productRelationships } from "../db/schema/product-relationships";
import { evidenceScopeIndex } from "../db/schema/product-families";
import { rowsOf } from "../db/client";
import type { EvidenceLedgerKind, EvidenceOwner } from "@x-cartographer/shared";
import { WORKSPACE_LIFECYCLE_LOCK_KEY } from "@x-cartographer/shared";

/** 事务句柄（drizzle transaction 回调参数）或普通连接——解析函数两者都接受 */
export type ScopeDb = Pick<DbInstance, "select" | "execute">;

/** 懒取连接（仓储方法的默认起点；事务内传入 tx 复用同一连接） */
async function conn(db?: ScopeDb): Promise<ScopeDb> {
  return db ?? ((await ensureDb()) as unknown as ScopeDb);
}

/** 产品 → 空间；产品不存在或未归属返回 null */
export async function workspaceOfProduct(
  productId: string | null | undefined,
  db?: ScopeDb,
): Promise<string | null> {
  if (!productId) return null;
  const c = await conn(db);
  const rows = rowsOf(
    await c.execute(sql`SELECT workspace_id FROM products WHERE id = ${productId} LIMIT 1`),
  );
  const value = rows[0]?.workspace_id;
  return typeof value === "string" ? value : null;
}

/** 一批产品 → 空间映射（缺失/未归属不出现） */
export async function workspaceByProductIds(
  productIds: string[],
  db?: ScopeDb,
): Promise<Map<string, string>> {
  if (productIds.length === 0) return new Map();
  const c = await conn(db);
  const rows = rowsOf(
    await c.execute(sql`
      SELECT id, workspace_id FROM products
      WHERE id = ANY(${sql.raw(`ARRAY[${productIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(",")}]`)})
        AND workspace_id IS NOT NULL`),
  );
  return new Map(
    rows
      .filter((r) => typeof r.workspace_id === "string")
      .map((r) => [String(r.id), String(r.workspace_id)]),
  );
}

/** 活动 → 产品 id */
export async function productIdOfActivity(
  activityId: string,
  db?: ScopeDb,
): Promise<string | null> {
  const c = await conn(db);
  const rows = rowsOf(
    await c.select({ productId: userActivities.productId })
      .from(userActivities)
      .where(eq(userActivities.id, activityId))
      .limit(1),
  );
  const value = rows[0]?.productId;
  return typeof value === "string" ? value : null;
}

/** 用户任务 → 活动 → 产品 id */
export async function productIdOfUserTask(
  userTaskId: string,
  db?: ScopeDb,
): Promise<string | null> {
  const c = await conn(db);
  const rows = rowsOf(
    await c
      .select({ productId: userActivities.productId })
      .from(userTasks)
      .innerJoin(userActivities, eq(userTasks.activityId, userActivities.id))
      .where(eq(userTasks.id, userTaskId))
      .limit(1),
  );
  const value = rows[0]?.productId;
  return typeof value === "string" ? value : null;
}

/** 故事 → 活动 → 产品 id（故事**没有**直接 product 列，必须经活动） */
export async function productIdOfStory(storyId: string, db?: ScopeDb): Promise<string | null> {
  const c = await conn(db);
  const rows = rowsOf(
    await c
      .select({ productId: userActivities.productId })
      .from(userStories)
      .innerJoin(userActivities, eq(userStories.activityId, userActivities.id))
      .where(eq(userStories.id, storyId))
      .limit(1),
  );
  const value = rows[0]?.productId;
  return typeof value === "string" ? value : null;
}

/** 版本 → 产品 id */
export async function productIdOfMilestone(
  milestoneId: string,
  db?: ScopeDb,
): Promise<string | null> {
  const c = await conn(db);
  const rows = rowsOf(
    await c.select({ productId: milestones.projectId }).from(milestones).where(eq(milestones.id, milestoneId)).limit(1),
  );
  const value = rows[0]?.productId;
  return typeof value === "string" ? value : null;
}

/** ADR → 产品 id */
export async function productIdOfAdr(adrId: string, db?: ScopeDb): Promise<string | null> {
  const c = await conn(db);
  const rows = rowsOf(
    await c.select({ productId: adrRecords.projectId }).from(adrRecords).where(eq(adrRecords.id, adrId)).limit(1),
  );
  const value = rows[0]?.productId;
  return typeof value === "string" ? value : null;
}

/**
 * DevTask 的产品归属（双锚定）。
 *
 * 返回 `{ productId, conflict }`：两条锚定路径都解析出产品**且不同** → `conflict: true`。
 * 调用方必须把它当作错误（`workspace_anchor_conflict`），不允许静默选一条——
 * 静默选边会让「任务属于哪个空间」取决于实现顺序，这是隔离契约最不能接受的失败模式。
 *
 * 注意：产品相同但两个锚定各自解析成功是正常的（模块锚定任务也可能挂着 story）。
 */
export async function resolveTaskProduct(
  taskId: string,
  db?: ScopeDb,
): Promise<{ productId: string | null; conflict: boolean }> {
  const c = await conn(db);
  const rows = rowsOf(
    await c
      .select({ productId: devTasks.productId, storyId: devTasks.storyId })
      .from(devTasks)
      .where(eq(devTasks.id, taskId))
      .limit(1),
  );
  const row = rows[0];
  if (!row) return { productId: null, conflict: false };
  const direct = typeof row.productId === "string" ? row.productId : null;
  const viaStory = typeof row.storyId === "string" ? await productIdOfStory(row.storyId, c) : null;
  if (direct && viaStory && direct !== viaStory) {
    return { productId: null, conflict: true };
  }
  return { productId: direct ?? viaStory ?? null, conflict: false };
}

/** 任务 → 空间（含双锚冲突标记） */
export async function workspaceOfTask(
  taskId: string,
  db?: ScopeDb,
): Promise<{ workspaceId: string | null; conflict: boolean }> {
  const { productId, conflict } = await resolveTaskProduct(taskId, db);
  if (conflict) return { workspaceId: null, conflict: true };
  return { workspaceId: await workspaceOfProduct(productId, db), conflict: false };
}

/**
 * 模块归属：模块身份是 `(product_id, slug)` 复合键。
 *
 * **仅凭 slug 永不解析**——不同产品可以有同名模块（`cli` / `delivery` 是常见名），
 * 猜错的后果是历史证据出现在错误空间，而调用方无法察觉。缺产品键即 fail-closed。
 */
export function moduleOwnerProductId(
  productId: string | null | undefined,
): string | null {
  return productId ?? null;
}

/** 证据实体类型（两个账本共用的一套归属规则） */
export type EvidenceEntityType =
  | "task"
  | "story"
  | "adr"
  | "milestone"
  | "system_module"
  | "user_activity"
  | "user_task"
  | "product"
  | "product_relationship"
  | "workspace"
  | "product_family";

/**
 * 解析一条证据的归属。
 *
 * @param entityType 证据的 `entity_type`
 * @param entityId   证据的 `entity_id`（模块时是 slug，**必须**配 `ownerProductId`）
 * @param ownerProductId 调用方已知的产品键（模块复合键的产品半边；缺省则判为不可解析）
 *
 * 返回 `null` 表示**无法解析归属**：调用方据此 fail-closed（写入拒绝 / 读取不可见）。
 */
export async function resolveEvidenceOwner(
  entityType: EvidenceEntityType,
  entityId: string,
  options: { ownerProductId?: string | null; db?: ScopeDb } = {},
): Promise<EvidenceOwner | null> {
  const db = options.db;
  const owner = async (productId: string | null): Promise<EvidenceOwner | null> => {
    const workspaceId = await workspaceOfProduct(productId, db);
    if (!workspaceId) return null;
    return { workspace_id: workspaceId, owner_product_id: productId, owner_module_slug: null };
  };

  switch (entityType) {
    case "product":
      return owner(entityId);
    case "user_activity": {
      const productId = await productIdOfActivity(entityId, db);
      return productId ? owner(productId) : null;
    }
    case "user_task": {
      const productId = await productIdOfUserTask(entityId, db);
      return productId ? owner(productId) : null;
    }
    case "story": {
      const productId = await productIdOfStory(entityId, db);
      return productId ? owner(productId) : null;
    }
    case "task": {
      const { productId, conflict } = await resolveTaskProduct(entityId, db);
      if (conflict) return null;
      return productId ? owner(productId) : null;
    }
    case "milestone": {
      const productId = await productIdOfMilestone(entityId, db);
      return productId ? owner(productId) : null;
    }
    case "adr": {
      const productId = await productIdOfAdr(entityId, db);
      return productId ? owner(productId) : null;
    }
    case "system_module": {
      // 复合键：产品键必须由调用方给出（仅 slug 永不解析，见 moduleOwnerProductId）
      const productId = moduleOwnerProductId(options.ownerProductId);
      if (!productId) return null;
      const resolved = await owner(productId);
      return resolved ? { ...resolved, owner_module_slug: entityId } : null;
    }
    case "product_relationship": {
      // 关系本身跨空间是不允许的；若两端不同空间，证据不可解析（不猜哪端算归属）
      const c = await conn(db);
      const rows = rowsOf(
        await c
          .select({
            consumer: productRelationships.consumerProductId,
            provider: productRelationships.providerProductId,
          })
          .from(productRelationships)
          .where(eq(productRelationships.id, entityId))
          .limit(1),
      );
      const row = rows[0];
      if (!row) return null;
      const consumerWs = await workspaceOfProduct(String(row.consumer), c);
      const providerWs = await workspaceOfProduct(String(row.provider), c);
      if (!consumerWs || consumerWs !== providerWs) return null;
      return {
        workspace_id: consumerWs,
        owner_product_id: null,
        owner_module_slug: null,
      };
    }
    case "workspace": {
      // 空间自身即 scope 根；只接受真实存在的空间
      const c = await conn(db);
      const rows = rowsOf(
        await c.execute(sql`SELECT id FROM workspaces WHERE id = ${entityId} LIMIT 1`),
      );
      if (!rows.length) return null;
      return { workspace_id: entityId, owner_product_id: null, owner_module_slug: null };
    }
    case "product_family": {
      const c = await conn(db);
      const rows = rowsOf(
        await c.execute(
          sql`SELECT workspace_id FROM product_families WHERE id = ${entityId} LIMIT 1`,
        ),
      );
      const ws = rows[0]?.workspace_id;
      return typeof ws === "string"
        ? { workspace_id: ws, owner_product_id: null, owner_module_slug: null }
        : null;
    }
    default:
      return null;
  }
}

/** 写入一条证据的 scope 投影（幂等：同键不重复插入） */
export async function writeEvidenceScope(
  ledgerKind: EvidenceLedgerKind,
  evidenceId: string,
  owner: EvidenceOwner,
  db?: ScopeDb,
): Promise<void> {
  const c = await conn(db);
  await c.execute(sql`
    INSERT INTO evidence_scope_index (ledger_kind, evidence_id, workspace_id, owner_product_id, owner_module_slug)
    VALUES (${ledgerKind}, ${evidenceId}, ${owner.workspace_id}, ${owner.owner_product_id}, ${owner.owner_module_slug})
    ON CONFLICT (ledger_kind, evidence_id) DO NOTHING`);
}

/**
 * 直接写证据行（不可变账本）之后补写 scope 投影。
 *
 * 只给「绕过 StatusChangeRepository.create 的受控路径」用——目前是 DevTask 的原子
 * claim（状态与证据必须在同一条 UPDATE 事务内完成，不能换成两次仓储调用）。
 * 其他地方一律走仓储，避免出现第二套索引写入逻辑。
 */
export async function indexStatusChangeScope(
  db: ScopeDb,
  evidenceId: string,
  entityType: EvidenceEntityType,
  entityId: string,
  ownerProductId: string | null = null,
): Promise<void> {
  try {
    const owner = await resolveEvidenceOwner(entityType, entityId, { ownerProductId, db });
    if (!owner) return;
    await writeEvidenceScope("status_change", evidenceId, owner, db);
  } catch {
    // 投影失败不阻断业务写入（账本是留痕不是门禁）；后果仅是该条历史不可见
  }
}

/** 一批证据 id → 可见的空间归属（仅返回入参里能解析出 scope 的） */
export async function evidenceScopes(
  ledgerKind: EvidenceLedgerKind,
  evidenceIds: string[],
  db?: ScopeDb,
): Promise<Map<string, string>> {
  if (evidenceIds.length === 0) return new Map();
  const c = await conn(db);
  const list = sql.raw(
    `ARRAY[${evidenceIds.map((id) => `'${id.replace(/'/g, "''")}'`).join(",")}]`,
  );
  const rows = rowsOf(
    await c.execute(sql`
      SELECT evidence_id, workspace_id FROM evidence_scope_index
      WHERE ledger_kind = ${ledgerKind} AND evidence_id = ANY(${list}) AND workspace_id IS NOT NULL`),
  );
  return new Map(rows.map((r) => [String(r.evidence_id), String(r.workspace_id)]));
}

/**
 * 判断一批证据是否都在给定空间内。
 * 未在索引里的证据按「不可解析」处理 → 返回 false（fail-closed，不假设归属）。
 */
export async function evidenceBelongsToWorkspace(
  ledgerKind: EvidenceLedgerKind,
  evidenceIds: string[],
  workspaceId: string,
  db?: ScopeDb,
): Promise<boolean> {
  if (evidenceIds.length === 0) return true;
  const scopes = await evidenceScopes(ledgerKind, evidenceIds, db);
  return evidenceIds.every((id) => scopes.get(id) === workspaceId);
}

/**
 * 闭包写串行化锁键（迁移提交 vs 关系/依赖写入）。
 *
 * 为什么需要：迁移提交在事务内重算闭包并校验「无跨空间边」，但**只锁产品行**挡不住
 * 并发新建一条跨空间关系或跨产品任务依赖——那条边不修改产品行。两者取同一把
 * 事务级 advisory lock 后互斥：要么边先写入（迁移重算会发现并阻断），
 * 要么迁移先提交（边写入时两端已在新空间，校验自然通过）。
 */
export const CLOSURE_WRITE_LOCK_KEY = "xcart.closure_writes";

/**
 * 在给定事务里取闭包写锁。关系与任务依赖的写路径、迁移提交都必须调用。
 *
 * **等锁后必须重读、不能用等锁前的结论**：advisory lock 是事务级，事务在等锁时
 * 已经开始，`REPEATABLE READ` 的快照可能在等锁前就建立——等锁期间别的迁移已提交，
 * 而本事务仍看到旧归属（phantom 漏判）。因此：
 *   - 提交事务用**默认 READ COMMITTED**（每条语句取新快照），锁内重算才看到最新已提交状态；
 *   - 写入方（关系/依赖）在锁内**重验归属与归档**，不采信路由层等锁前的校验结果。
 */
export async function lockClosureWrites(db: ScopeDb): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${CLOSURE_WRITE_LOCK_KEY}))`);
}

/**
 * 锁内归属重验：找出**存在但属于别的空间**的产品。
 *
 * 只返回「归属不符」的 id，**不包含「不存在」**——不存在是调用方的另一类语义
 * （例如关系创建里应由外键报 400 foreign_key_violation，任务依赖里应由
 * dependency-graph 报 400 dangling_dependency）。把两者混成一个 403 会把
 * 「id 写错」误报成「越权」，调用方无法区分。
 */
export async function productsOutsideScope(
  db: ScopeDb,
  productIds: Array<string | null | undefined>,
  workspaceId: string,
): Promise<string[]> {
  const ids = [...new Set(productIds.filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return [];
  const list = sql.raw(`ARRAY[${ids.map((i) => `'${i.replace(/'/g, "''")}'`).join(",")}]::text[]`);
  const rows = rowsOf(
    await db.execute(sql`SELECT id, workspace_id FROM products WHERE id = ANY(${list})`),
  );
  const byId = new Map(rows.map((r) => [String(r.id), String(r.workspace_id ?? "")]));
  return ids.filter((id) => {
    const actual = byId.get(id);
    return actual !== undefined && actual !== workspaceId;
  });
}

/**
 * 空间生命周期临界区：删除/归档/恢复必须串行执行。
 *
 * 「至少保留一个 active 空间」与「非空不可删」都是**集合级**谓词——两个并发请求各自
 * 读到「还有 2 个 active」时都会通过，于是双双成功、留下 0 个 active。
 * 事务级 advisory lock 让判定与写入同处一个临界区。
 */
export async function lockWorkspaceLifecycle(db: ScopeDb): Promise<void> {
  await db.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${WORKSPACE_LIFECYCLE_LOCK_KEY}))`,
  );
}

/** 统计某空间内的实体数量（归档/删除谓词与列表计数共用） */
export async function scopeCounts(
  db: ScopeDb,
  workspaceId: string,
): Promise<{ product_count: number; family_count: number }> {
  const rows = rowsOf(
    await db.execute(sql`
      SELECT
        (SELECT count(*)::int FROM products WHERE workspace_id = ${workspaceId}) AS product_count,
        (SELECT count(*)::int FROM product_families WHERE workspace_id = ${workspaceId}) AS family_count`),
  );
  const row = rows[0] ?? {};
  return {
    product_count: Number(row.product_count ?? 0),
    family_count: Number(row.family_count ?? 0),
  };
}

/** 产品 id 列表是否全部属于该空间（迁移预检/批量操作校验用） */
export async function allInWorkspace(
  productIds: string[],
  workspaceId: string,
  db?: ScopeDb,
): Promise<boolean> {
  const map = await workspaceByProductIds(productIds, db);
  return productIds.every((id) => map.get(id) === workspaceId);
}

/** 组合条件助手：`workspace_id = scope AND id = id`（供仓储构造 where） */
export function inScope(column: typeof products.workspaceId, workspaceId: string) {
  return and(eq(column, workspaceId));
}
