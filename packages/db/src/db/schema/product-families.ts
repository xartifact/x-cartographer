import {
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  index,
  primaryKey,
} from 'drizzle-orm/pg-core';
import type { Provenance, WorkspaceStatus } from '@x-cartographer/shared';

/**
 * 产品族（ProductFamily）—— 空间内的**生态归属**，扁平不嵌套。
 *
 * 设计：docs/design/workspaces-and-product-families.md §2/§3.3。
 * - 必须带 `workspace_id`：族只属一个空间，跨空间的「族组合视图」本期明确不做。
 * - 名在空间内唯一（不同空间可以有同名族）。
 * - 产品 0 或 1 个主族（`products.family_id`），未归族是合法状态。
 * - 归档语义是**定死**的：保留成员归属标签与历史，禁止新增成员，允许显式移出，
 *   产品本身仍可正常编辑（族只是分类，不是门禁）。
 *
 * 同样属于约束空间：写入带 `provenance`，变更留证据。
 * 与 `workspaces` 相同，这里不建到 `workspaces` 的外键——空间存在性由仓储层校验并给出
 * 可比错误码 `workspace_not_found`，而不是让数据库抛 23503 变成 500。
 */
export const productFamilies = pgTable(
  'product_families',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull(),
    name: text('name').notNull(),
    note: text('note').notNull().default(''),
    status: text('status').$type<WorkspaceStatus>().notNull().default('active'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    provenance: text('provenance').$type<Provenance>().notNull().default('agent_inferred'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // 名在空间内唯一：跨空间同名合法（它们是不同的族）
    uniqueIndex('product_families_workspace_name_unique_idx').on(t.workspaceId, t.name),
    index('product_families_workspace_idx').on(t.workspaceId, t.status),
  ],
);

/**
 * 证据 scope 投影索引（`evidence_scope_index`）—— **技术索引，不是领域实体**。
 *
 * 为什么必须单独一张表（而不是给证据表加列）：
 * `status_changes` 与 `product_relationship_events` 是 **append-only 证据**，
 * AGENTS 与 domain-model.md §5 都规定「Evidence never rewritten / rows never updated」。
 * 给它们加 scope 列意味着迁移要 UPDATE 既有行，那是改写历史行；加可空列再回填同样违反。
 * 因此 scope 归属放在这张**可重建**的索引表：证据正文一行都不动，索引行随迁移更新。
 *
 * 复合主键 `(ledger_kind, evidence_id)` 是必须的：两个账本各自独立分配短 ID，
 * `SC-012` 与 `RELEV-012` 虽前缀不同但都来自独立序列，单靠 evidence_id 无法唯一定位。
 *
 * `workspace_id IS NULL` 表示**无法解析归属**（实体已删且无残留线索，或模块证据仅有裸 slug）：
 * 这类证据不进入任何按空间过滤的响应（fail-closed），但**保留行**，不删不猜。
 * 已删产品但当时解析成功的证据保留墓碑归属（`owner_product_id` 是普通列，无 FK、不级联），
 * 这样「它曾属于 A 空间」可证，同时因为实体不存在，其正文不会出现在任何查询里。
 */
export const evidenceScopeIndex = pgTable(
  'evidence_scope_index',
  {
    ledgerKind: text('ledger_kind').notNull(),
    evidenceId: text('evidence_id').notNull(),
    /** NULL = 无法解析 → 不可见（fail-closed） */
    workspaceId: text('workspace_id'),
    /** 归属产品；模块证据带复合键的产品半边 */
    ownerProductId: text('owner_product_id'),
    /** 模块 slug；仅 system_module 证据有值 */
    ownerModuleSlug: text('owner_module_slug'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // 复合主键：两个账本序号各自独立，必须带 ledger_kind
    primaryKey({ columns: [t.ledgerKind, t.evidenceId] }),
    // 读路径：按空间 + 账本类型取一批证据的 scope；历史查询按证据定位
    index('evidence_scope_index_scope_idx').on(t.workspaceId, t.ledgerKind),
  ],
);
