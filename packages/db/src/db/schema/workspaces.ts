import { pgTable, text, timestamp, uniqueIndex, index } from 'drizzle-orm/pg-core';
import type { Provenance, WorkspaceStatus } from '@x-cartographer/shared';

/**
 * 工作空间（Workspace）—— 用户侧内容容器，**不是**访问控制边界。
 *
 * 设计：docs/design/workspaces-and-product-families.md §2/§3。
 * - 属于**约束空间**（domain-model.md §3）：写入必带 `provenance`，变更留证据。
 * - 名称同级唯一；系统**不得**按名字做行为分支（尤其不能按「工作/个人」推断归属）。
 * - 归档 = 整空间只读（业务写拒绝，读放开）；可解归档；**非空不可删除**；
 *   系统必须至少保留一个 active 空间（集合级谓词，靠 advisory lock 串行化）。
 *
 * 没有任何其它实体认这个 id 做外键：产品通过自身 `workspace_id` 指向它，族同理。
 * 之所以不给 `products.workspace_id` 建 FK：产品是 scope 根的载体，迁移时同一事务内
 * 先改产品再核对空间，加 FK 只会把「空间必须存在」的校验交给数据库抛出不可读错误。
 * 存在性由仓储层显式校验（错误码可比）。
 */
export const workspaces = pgTable(
  'workspaces',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    /** 用户备注；空串表示未填 */
    note: text('note').notNull().default(''),
    status: text('status').$type<WorkspaceStatus>().notNull().default('active'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    provenance: text('provenance').$type<Provenance>().notNull().default('agent_inferred'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // 名称同级唯一：同名空间会让「切空间」在界面上不可区分
    uniqueIndex('workspaces_name_unique_idx').on(t.name),
    // 归档判定要扫 active 集合（集合级谓词，见 WORKSPACE_LIFECYCLE_LOCK_KEY）
    index("workspaces_status_idx").on(t.status),
  ],
);
