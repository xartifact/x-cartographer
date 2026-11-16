import { pgTable, text, jsonb, timestamp, integer, bigserial, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { products } from './products';
import type {
  ProductRelationshipEvent,
  ProductRelationshipKind,
  ProductRelationshipStatus,
  Provenance,
} from '@x-cartographer/shared';

/**
 * 产品关系（ProductRelationship）—— 约束空间，见 docs/design/product-portfolio.md §4。
 *
 * 单权威方向：consumer（使用方）→ provider（提供方）。
 * 两端外键 `ON DELETE RESTRICT`：任何状态（含 retired）的关系都阻止产品被物理删除，
 * 保住历史端点；撤销不是删除授权。
 */
export const productRelationships = pgTable(
  'product_relationships',
  {
    id: text('id').primaryKey(),
    consumerProductId: text('consumer_product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'restrict' }),
    providerProductId: text('provider_product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'restrict' }),
    kind: text('kind').$type<ProductRelationshipKind>().notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    status: text('status').$type<ProductRelationshipStatus>().notNull().default('planned'),
    provenance: text('provenance').$type<Provenance>().notNull().default('agent_inferred'),
    basis: text('basis').notNull(),
    /** 并发写保护（CAS）；每次成功写入 +1 */
    revision: integer('revision').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    /**
     * 重复保护：同一对产品、同一 kind、同名（去首尾空白）的未撤销关系只能有一条。
     * 只看「未撤销」——撤销后再次采用建新关系，以区分不同使用时期。
     * 并发重复由该部分唯一索引兜底，服务端预检查只负责给出可读的「已存在」响应。
     */
    uniqueIndex('product_relationships_active_unique_idx')
      .on(
        table.consumerProductId,
        table.providerProductId,
        table.kind,
        sql`btrim(${table.name})`,
      )
      .where(sql`${table.status} <> 'retired'`),
  ],
);

/**
 * 关系事件（追加型证据）。专用表而非复用 status_changes：
 * 关系写入需要保存完整前后快照与 revision，塞进 status_changes.reason 会让
 * 五字段证据结构承载业务快照。统一历史入口对关系 ID 按本表投影。
 */
export const productRelationshipEvents = pgTable('product_relationship_events', {
  id: text('id').primaryKey(),
  relationshipId: text('relationship_id')
    .notNull()
    .references(() => productRelationships.id, { onDelete: 'restrict' }),
  action: text('action').$type<ProductRelationshipEvent['action']>().notNull(),
  /** created 时为 null */
  previous: jsonb('previous').$type<ProductRelationshipEvent['previous']>(),
  current: jsonb('current').$type<ProductRelationshipEvent['current']>().notNull(),
  revision: integer('revision').notNull(),
  provenance: text('provenance').$type<Provenance>().notNull(),
  reason: text('reason').notNull(),
  changedBy: text('changed_by'),
  changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
  seq: bigserial('seq', { mode: 'number' }),
});

/**
 * 关系写入幂等键（**仅关系写入**，不建设全站幂等框架）。
 *
 * 事务内先插入本行占位（`ON CONFLICT DO NOTHING`）取得该键的唯一写入资格，
 * 再写业务表与事件，最后把结果写回 `response`——三者同一事务提交。
 * 因此 `response` 必须可空：为 null 表示「已被某请求持有，结果尚未提交」。
 * 同键同请求 → 重放已存响应、不追加事件；同键不同请求 → 409。
 */
export const productRelationshipRequests = pgTable('product_relationship_requests', {
  key: text('key').primaryKey(),
  fingerprint: text('fingerprint').notNull(),
  response: jsonb('response').$type<unknown>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
