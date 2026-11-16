import { pgTable, text, jsonb, timestamp, index } from 'drizzle-orm/pg-core';

/**
 * 产品（Product）—— 原 Project 正名。
 * 产品是持续演进的需求载体（非时间性"项目"），承载用户故事地图与发布线。
 * 见 docs/design/story-map-redesign.md §3.1。
 */
export const products = pgTable('products', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  metadata: jsonb('metadata')
    .$type<{
      tech_stack: string[];
      version: string;
      tags: string[];
      total_stories?: number;
      total_tasks?: number;
      total_estimation?: number;
    }>()
    .notNull()
    .default({
      tech_stack: [],
      version: '1.0.0',
      tags: [],
    }),
  settings: jsonb('settings')
    .$type<{
      auto_save: boolean;
      display_preferences: {
        show_priority_colors: boolean;
        show_estimation: boolean;
        default_view: 'map' | 'list' | 'kanban';
      };
      workspace_dir?: string;
    }>()
    .notNull(),
  /** 主张来源（domain-model.md §3；约束空间实体必带） */
  provenance: text('provenance').$type<'human_asserted' | 'agent_inferred' | 'imported'>().notNull().default('agent_inferred'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  /**
   * 内容 scope 归属（工作空间）。**产品是既有子树里唯一的 scope 根**：
   * 活动/用户任务/故事/任务/版本/ADR/模块都经真实父链继承，不各自加列。
   *
   * 可空是为了容纳迁移前的存量行（DDL 先加可空列，再由 migrate-workspaces.ts 统一
   * 归入 `WS-000 待归类`）。运行期**每一条**读路径都要求 `workspace_id = <scope>`，
   * 残留的 NULL 行不会出现在任何空间里——只有迁移脚本会看到它。
   *
   * 不建 FK：见 workspaces.ts 的说明（存在性由仓储层校验并给出可比错误码 `workspace_not_found`，
   * 而不是让数据库抛 23503 变成 500）。
   */
  workspaceId: text('workspace_id'),
  /**
   * 主产品族（0 或 1 个）。NULL = 未归族，是合法状态。
   * 换空间只能走迁移（设计 §5.3），因此 PATCH 只允许在同空间内改族或置 NULL。
   */
  familyId: text('family_id'),
}, (t) => [
  // 全部列表/统计/搜索都按 scope 过滤，这是最热的查询条件
  index('products_workspace_idx').on(t.workspaceId, t.createdAt),
  index('products_family_idx').on(t.familyId),
]);
