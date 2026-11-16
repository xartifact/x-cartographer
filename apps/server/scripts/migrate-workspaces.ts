#!/usr/bin/env bun
/**
 * 工作空间存量迁移（幂等，可对任意库状态重跑）
 *
 * 设计：docs/design/workspaces-and-product-families.md §5.4；
 * 契约：docs/design/workspaces-implementation-contract.md §5/§6。
 *
 * 做四件事，顺序固定：
 *   1. 建 `WS-000 待归类`（存在则跳过）；至少一个 active 空间由它保证。
 *   2. 把所有 `workspace_id IS NULL` 的产品归入 WS-000。**不按产品名推断工作/个人**——
 *      用户只补资料，系统不替用户分类。
 *   3. 回填 `evidence_scope_index`：只 **INSERT** 索引行，**绝不 UPDATE** 证据表任何列
 *      （status_changes / product_relationship_events 是 append-only）。解析不出归属的
 *      插 `workspace_id = NULL`（不可见且不猜）；已存在索引行则跳过（幂等）。
 *   4. 推进短 ID 序列（workspace / productFamily），避免新实体撞已有 ID。
 *
 * 不做：不重跑 `run-migrate-story-map.ts`（那是一次性编排）；不改 ID、故事、任务、
 *       版本、ADR、关系、profile、证据正文。
 *
 * 用法：cd apps/server && XPR_DB_DIR=<dir> bun scripts/migrate-workspaces.ts [--dry-run]
 * 前置：gateway 必须已停止（PGlite 单实例）。
 */
import { sql } from "drizzle-orm";
import {
  ensureDb,
  rowsOf,
  resolveEvidenceOwner,
  bumpSequenceTo,
  type DbInstance,
  type EvidenceEntityType,
} from "@x-cartographer/db";
import { PENDING_WORKSPACE_ID, PENDING_WORKSPACE_NAME } from "@x-cartographer/shared";

const DRY_RUN = process.argv.includes("--dry-run");
let db: DbInstance;

const q = async (s: string): Promise<Array<Record<string, unknown>>> =>
  rowsOf(await db.execute(sql.raw(s)));
const exec = async (s: string, label: string): Promise<void> => {
  if (DRY_RUN) {
    console.log(`  [dry] ${label}`);
    return;
  }
  await db.execute(sql.raw(s));
  console.log(`  ✓ ${label}`);
};

/** 证据表快照（用于「正文一字未改」的前后断言） */
async function evidenceDigest(): Promise<{ sc: string; rel: string }> {
  const [scRow] = await q(`
    SELECT md5(coalesce(string_agg(
      id || '|' || entity_id || '|' || entity_type || '|' || previous_status || '|' ||
      new_status || '|' || coalesce(reason,'') || '|' || coalesce(changed_by,'') || '|' ||
      changed_at::text || '|' || seq::text, E'\\n' ORDER BY id), '')) AS d
    FROM status_changes`);
  const [relRow] = await q(`
    SELECT md5(coalesce(string_agg(
      id || '|' || relationship_id || '|' || action || '|' || revision::text || '|' ||
      coalesce(reason,'') || '|' || coalesce(changed_by,'') || '|' || changed_at::text || '|' ||
      seq::text, E'\\n' ORDER BY id), '')) AS d
    FROM product_relationship_events`);
  return { sc: String(scRow?.d ?? ""), rel: String(relRow?.d ?? "") };
}

async function main(): Promise<void> {
  db = await ensureDb();
  console.log(`=== 工作空间存量迁移（${DRY_RUN ? "DRY-RUN" : "APPLY"}）===`);

  const before = await q(`
    SELECT
      (SELECT count(*)::int FROM products) AS products,
      (SELECT count(*)::int FROM products WHERE workspace_id IS NULL) AS unassigned,
      (SELECT count(*)::int FROM user_activities) AS activities,
      (SELECT count(*)::int FROM user_stories) AS stories,
      (SELECT count(*)::int FROM dev_tasks) AS tasks,
      (SELECT count(*)::int FROM milestones) AS milestones,
      (SELECT count(*)::int FROM system_modules) AS modules,
      (SELECT count(*)::int FROM adr_records) AS adrs,
      (SELECT count(*)::int FROM status_changes) AS evidence,
      (SELECT count(*)::int FROM product_relationships) AS relationships`);
  console.log(`[before] ${JSON.stringify(before[0])}`);
  const digestBefore = await evidenceDigest();

  // ── 1) 兜底空间 ────────────────────────────────────────────
  const existing = await q(
    `SELECT id, name, status FROM workspaces WHERE id = '${PENDING_WORKSPACE_ID}'`,
  );
  if (existing.length) {
    console.log(`  · ${PENDING_WORKSPACE_ID} 已存在（${existing[0]!.name} / ${existing[0]!.status}）`);
  } else {
    await exec(
      `INSERT INTO workspaces (id, name, note, status, provenance)
       VALUES ('${PENDING_WORKSPACE_ID}', '${PENDING_WORKSPACE_NAME}',
               '存量产品兜底空间：迁移时未分类的产品都在这里，由用户显式选择后移动。',
               'active', 'imported')`,
      // provenance = imported：这个容器由迁移工具**自动生成**，不是人的主张。
      // 标 human_asserted 会让后续读者误以为「有人决定把所有产品放这里」——
      // 实际是系统兜底（domain-model §3：agent 推断不得冒充人类断言）。
      `创建兜底空间 ${PENDING_WORKSPACE_ID}「${PENDING_WORKSPACE_NAME}」`,
    );
    // 序列推进：避免后续 create 分配到已被占用的 WS-000
    if (!DRY_RUN) {
      await db.execute(sql.raw(`CREATE SEQUENCE IF NOT EXISTS workspace_id_seq`));
      await db.execute(
        sql.raw(
          `SELECT setval('workspace_id_seq', GREATEST((SELECT last_value FROM workspace_id_seq), 1))`,
        ),
      );
    }
  }

  // ── 2) 存量产品归入兜底空间 ────────────────────────────────
  const unassigned = Number(before[0]?.unassigned ?? 0);
  if (unassigned > 0) {
    await exec(
      `UPDATE products SET workspace_id = '${PENDING_WORKSPACE_ID}', updated_at = now()
       WHERE workspace_id IS NULL`,
      `${unassigned} 个无空间产品归入 ${PENDING_WORKSPACE_ID}（不按名称推断）`,
    );
  } else {
    console.log("  · 无待归类产品");
  }

  // ── 3) 证据 scope 索引回填（只 INSERT，不改证据表）────────────
  const productWs = new Map<string, string>();
  for (const row of await q(`SELECT id, workspace_id FROM products WHERE workspace_id IS NOT NULL`)) {
    productWs.set(String(row.id), String(row.workspace_id));
  }

  const existingIndex = new Set(
    (await q(`SELECT ledger_kind || ':' || evidence_id AS k FROM evidence_scope_index`)).map((r) =>
      String(r.k),
    ),
  );

  let indexed = 0;
  let unresolved = 0;
  let skipped = 0;

  const indexOne = async (
    ledgerKind: "status_change" | "relationship_event",
    evidenceId: string,
    entityType: string,
    entityId: string,
    ownerProductId: string | null,
  ): Promise<void> => {
    const key = `${ledgerKind}:${evidenceId}`;
    if (existingIndex.has(key)) {
      skipped++;
      return;
    }
    const owner = await resolveEvidenceOwner(entityType as EvidenceEntityType, entityId, {
      ownerProductId,
      // 迁移期产品空间可能刚被写入，直接用缓存避免 N 次查询
      db: db as never,
    });
    if (!owner) {
      unresolved++;
      if (!DRY_RUN) {
        await db.execute(sql`
          INSERT INTO evidence_scope_index (ledger_kind, evidence_id, workspace_id)
          VALUES (${ledgerKind}, ${evidenceId}, NULL)
          ON CONFLICT (ledger_kind, evidence_id) DO NOTHING`);
      }
      return;
    }
    indexed++;
    if (!DRY_RUN) {
      await db.execute(sql`
        INSERT INTO evidence_scope_index (ledger_kind, evidence_id, workspace_id, owner_product_id, owner_module_slug)
        VALUES (${ledgerKind}, ${evidenceId}, ${owner.workspace_id}, ${owner.owner_product_id}, ${owner.owner_module_slug})
        ON CONFLICT (ledger_kind, evidence_id) DO NOTHING`);
    }
  };

  for (const row of await q(
    `SELECT id, entity_id, entity_type FROM status_changes ORDER BY seq`,
  )) {
    const entityType = String(row.entity_type);
    // system_module 证据：若某产品下恰有一个同名 slug 可唯一解析，则用复合键补齐；
    // 有歧义（多产品同名）或缺产品键 → 不解析（fail-closed）
    let ownerProductId: string | null = null;
    if (entityType === "system_module") {
      const candidates = await q(
        `SELECT product_id FROM system_modules WHERE id = '${String(row.entity_id).replace(/'/g, "''")}'`,
      );
      const unique = new Set(candidates.map((r) => String(r.product_id)));
      ownerProductId = unique.size === 1 ? [...unique][0]! : null;
    }
    await indexOne("status_change", String(row.id), entityType, String(row.entity_id), ownerProductId);
  }
  console.log(`  · status_changes 索引：新增 ${indexed} 无法解析 ${unresolved} 已存在 ${skipped}`);

  let relIndexed = 0;
  let relUnresolved = 0;
  let relSkipped = 0;
  for (const row of await q(
    `SELECT id, relationship_id FROM product_relationship_events ORDER BY seq`,
  )) {
    const before = { indexed, unresolved, skipped };
    await indexOne("relationship_event", String(row.id), "product_relationship", String(row.relationship_id), null);
    if (indexed > before.indexed) relIndexed++;
    else if (unresolved > before.unresolved) relUnresolved++;
    else relSkipped++;
  }
  console.log(
    `  · relationship_event 索引：新增 ${relIndexed} 无法解析 ${relUnresolved} 已存在 ${relSkipped}`,
  );

  // ── 4) 短 ID 序列推进 ─────────────────────────────────────
  if (!DRY_RUN) {
    await bumpSequenceTo("workspace", 0);
    await bumpSequenceTo("productFamily", 0);
    console.log("  ✓ workspace / productFamily 序列就绪");
  }

  // ── 后置断言 ─────────────────────────────────────────────
  if (DRY_RUN) {
    console.log("[DRY-RUN 完成未写入]");
    process.exit(0);
  }

  const after = await q(`
    SELECT
      (SELECT count(*)::int FROM products) AS products,
      (SELECT count(*)::int FROM products WHERE workspace_id IS NULL) AS unassigned,
      (SELECT count(*)::int FROM user_activities) AS activities,
      (SELECT count(*)::int FROM user_stories) AS stories,
      (SELECT count(*)::int FROM dev_tasks) AS tasks,
      (SELECT count(*)::int FROM milestones) AS milestones,
      (SELECT count(*)::int FROM system_modules) AS modules,
      (SELECT count(*)::int FROM adr_records) AS adrs,
      (SELECT count(*)::int FROM status_changes) AS evidence,
      (SELECT count(*)::int FROM product_relationships) AS relationships,
      (SELECT count(*)::int FROM workspaces) AS workspaces,
      (SELECT count(*)::int FROM evidence_scope_index) AS indexed,
      (SELECT count(*)::int FROM evidence_scope_index WHERE workspace_id IS NULL) AS unindexed`);
  console.log(`[after]  ${JSON.stringify(after[0])}`);

  const digestAfter = await evidenceDigest();
  const failures: string[] = [];

  const a = before[0]!;
  const b = after[0]!;
  for (const key of ["products", "activities", "stories", "tasks", "milestones", "modules", "adrs", "evidence", "relationships"]) {
    if (Number(a[key]) !== Number(b[key])) {
      failures.push(`${key}: 迁移前 ${a[key]} ≠ 迁移后 ${b[key]}`);
    }
  }
  if (Number(b.unassigned) !== 0) failures.push(`仍有 ${b.unassigned} 个产品无工作空间`);
  if (digestBefore.sc !== digestAfter.sc) failures.push("status_changes 正文被改动（违反 append-only）");
  if (digestBefore.rel !== digestAfter.rel) {
    failures.push("product_relationship_events 正文被改动（违反 append-only）");
  }
  const totalEvidence = Number(b.evidence) + 0;
  const indexedRows = Number(b.indexed);
  if (indexedRows < totalEvidence) {
    // 关系事件数还没算进来，用下面的显式核对
    const relEvents = Number(
      (await q(`SELECT count(*)::int AS n FROM product_relationship_events`))[0]?.n ?? 0,
    );
    if (indexedRows < totalEvidence + relEvents) {
      failures.push(`索引行不足：${indexedRows} < ${totalEvidence}+${relEvents}`);
    }
  }

  if (failures.length) {
    console.error(`\n[assert-fail]\n  ${failures.join("\n  ")}`);
    process.exit(1);
  }
  console.log("  ✓ 行数守恒、证据正文未改、全部产品已归属、索引覆盖完整");
  console.log("WORKSPACE MIGRATION PASS");
  process.exit(0);
}

main();
