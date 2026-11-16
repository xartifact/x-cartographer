/**
 * 工作空间与产品族 —— 幂等 DDL（schema：0013）
 *
 * 与其他 DDL 模块同构（adr-review-ddl.ts / agent-claim-ddl.ts / product-relationship-ddl.ts）：
 * 全部语句 `IF NOT EXISTS`，可对任意库状态反复执行。运行时（client.ts 的 TABLE_SQLS）
 * 与增量迁移脚本（migrate-schema.ts）**共用同一份**，杜绝「运行时建的表」与「迁移建的表」
 * 漂移。
 *
 * append-only 纪律（AGENTS / domain-model.md §5）：
 * 这里**绝不**给 status_changes / product_relationship_events 加列。证据 scope 归属放在
 * 独立的技术索引表 evidence_scope_index——迁移只需插入索引行，不需要 UPDATE 既有证据行。
 */
export const WORKSPACE_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS "workspaces" (
    "id" text PRIMARY KEY NOT NULL,
    "name" text NOT NULL,
    "note" text DEFAULT '' NOT NULL,
    "status" text DEFAULT 'active' NOT NULL,
    "archived_at" timestamp with time zone,
    "provenance" text DEFAULT 'agent_inferred' NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  // 名称同级唯一：同名空间在切换器里不可区分
  `CREATE UNIQUE INDEX IF NOT EXISTS "workspaces_name_unique_idx" ON "workspaces" ("name")`,
  `CREATE INDEX IF NOT EXISTS "workspaces_status_idx" ON "workspaces" ("status")`,

  `CREATE TABLE IF NOT EXISTS "product_families" (
    "id" text PRIMARY KEY NOT NULL,
    "workspace_id" text NOT NULL,
    "name" text NOT NULL,
    "note" text DEFAULT '' NOT NULL,
    "status" text DEFAULT 'active' NOT NULL,
    "archived_at" timestamp with time zone,
    "provenance" text DEFAULT 'agent_inferred' NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  // 族名只在所属空间内唯一（不同空间可以有同名族）
  `CREATE UNIQUE INDEX IF NOT EXISTS "product_families_workspace_name_unique_idx"
     ON "product_families" ("workspace_id", "name")`,
  `CREATE INDEX IF NOT EXISTS "product_families_workspace_idx"
     ON "product_families" ("workspace_id", "status")`,

  // scope 根：产品新增两列。可空以容纳迁移前存量（迁移脚本统一归入 WS-000）
  `ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "workspace_id" text`,
  `ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "family_id" text`,
  `CREATE INDEX IF NOT EXISTS "products_workspace_idx" ON "products" ("workspace_id", "created_at")`,
  `CREATE INDEX IF NOT EXISTS "products_family_idx" ON "products" ("family_id")`,

  /**
   * 证据 scope 投影（技术索引，非领域实体）。证据表本身零改动：
   * append-only 是既有强约束，回填 scope 只能新增索引行。
   */
  `CREATE TABLE IF NOT EXISTS "evidence_scope_index" (
    "ledger_kind" text NOT NULL,
    "evidence_id" text NOT NULL,
    "workspace_id" text,
    "owner_product_id" text,
    "owner_module_slug" text,
    "resolved_at" timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY ("ledger_kind", "evidence_id")
  )`,
  `CREATE INDEX IF NOT EXISTS "evidence_scope_index_scope_idx"
     ON "evidence_scope_index" ("workspace_id", "ledger_kind")`,
  // 按证据反查归属（history/trace 的单实体路径）
  `CREATE INDEX IF NOT EXISTS "evidence_scope_index_evidence_idx"
     ON "evidence_scope_index" ("ledger_kind", "evidence_id") WHERE "workspace_id" IS NULL`,
];
