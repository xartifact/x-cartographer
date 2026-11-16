/**
 * Product relationship DDL（0012）：启动期幂等 DDL + migrate-schema.ts 复用同一份声明。
 *
 * 与 drizzle schema（schema/product-relationships.ts）必须保持一致——两边漂移会让
 * 启动建表与测试临时库、生产迁移产生不同结构（历史事故：代码升级、库未迁移）。
 */
export const PRODUCT_RELATIONSHIP_DDL = [
  `CREATE TABLE IF NOT EXISTS "product_relationships" (
    "id" text PRIMARY KEY NOT NULL,
    "consumer_product_id" text NOT NULL REFERENCES "products"("id") ON DELETE RESTRICT,
    "provider_product_id" text NOT NULL REFERENCES "products"("id") ON DELETE RESTRICT,
    "kind" text NOT NULL CHECK ("kind" IN ('uses_library', 'calls_service', 'consumes_data')),
    "name" text NOT NULL,
    "description" text DEFAULT '' NOT NULL,
    "status" text DEFAULT 'planned' NOT NULL CHECK ("status" IN ('planned', 'active', 'retired')),
    "provenance" text DEFAULT 'agent_inferred' NOT NULL,
    "basis" text NOT NULL,
    "revision" integer DEFAULT 1 NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CHECK ("consumer_product_id" <> "provider_product_id")
  )`,
  // 重复保护：未撤销关系的 (consumer, provider, kind, trim(name)) 唯一
  `CREATE UNIQUE INDEX IF NOT EXISTS "product_relationships_active_unique_idx"
    ON "product_relationships" ("consumer_product_id", "provider_product_id", "kind", btrim("name"))
    WHERE "status" <> 'retired'`,
  `CREATE INDEX IF NOT EXISTS "product_relationships_consumer_idx" ON "product_relationships" ("consumer_product_id")`,
  `CREATE INDEX IF NOT EXISTS "product_relationships_provider_idx" ON "product_relationships" ("provider_product_id")`,
  `CREATE TABLE IF NOT EXISTS "product_relationship_events" (
    "id" text PRIMARY KEY NOT NULL,
    "relationship_id" text NOT NULL REFERENCES "product_relationships"("id") ON DELETE RESTRICT,
    "action" text NOT NULL CHECK ("action" IN ('created', 'updated', 'retired')),
    "previous" jsonb,
    "current" jsonb NOT NULL,
    "revision" integer NOT NULL,
    "provenance" text NOT NULL,
    "reason" text NOT NULL,
    "changed_by" text,
    "changed_at" timestamp with time zone DEFAULT now() NOT NULL,
    "seq" bigserial NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS "product_relationship_events_relationship_idx" ON "product_relationship_events" ("relationship_id")`,
  `CREATE TABLE IF NOT EXISTS "product_relationship_requests" (
    "key" text PRIMARY KEY NOT NULL,
    "fingerprint" text NOT NULL,
    "response" jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  // 已建表的库：response 从 NOT NULL 放宽为 NULL（占位行尚无结果）
  `ALTER TABLE "product_relationship_requests" ALTER COLUMN "response" DROP NOT NULL`,
];
