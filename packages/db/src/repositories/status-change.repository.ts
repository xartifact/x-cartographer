import { eq, desc, sql } from 'drizzle-orm';
import { ensureDb, rowsOf } from '../db/client';
import { statusChanges } from '../db/schema/status-changes';
import { generateShortId } from '../lib/short-id';
import { writeEvidenceScope, resolveEvidenceOwner, type EvidenceEntityType } from '../lib/scope';
import type { StatusChangeRecord } from '@x-cartographer/shared';

/**
 * 证据 scope 归属的写入期解析选项。
 *
 * `ownerProductId` 只有 `system_module` 需要（模块身份是 `(product_id, slug)` 复合键）；
 * 其余实体经真实父链解析。解析不出归属时**不阻断写入**：账本是留痕不是门禁
 * （constraint-ledger.ts 的既有约定），但该条证据不写 scope 索引 → 任何按空间过滤的
 * 查询都看不到它（fail-closed，不猜归属）。
 */
export interface EvidenceScopeOptions {
  ownerProductId?: string | null;
}

export class StatusChangeRepository {
  async findByEntityId(entityId: string): Promise<StatusChangeRecord[]> {
    const db = await ensureDb();
    const rows = await db
      .select()
      .from(statusChanges)
      .where(eq(statusChanges.entityId, entityId))
      // seq 兜底：changedAt 精度不足（同秒多次写入，测试/批量场景实测）时顺序不稳定
      .orderBy(desc(statusChanges.changedAt), desc(statusChanges.seq));

    return rows.map(this.toRecord);
  }

  async findAll(): Promise<StatusChangeRecord[]> {
    const db = await ensureDb();
    const rows = await db
      .select()
      .from(statusChanges)
      .orderBy(desc(statusChanges.changedAt), desc(statusChanges.seq));
    return rows.map(this.toRecord);
  }

  /**
   * 写入账本。id 由调用方传入时沿用（迁移/回放需要稳定 ID）；
   * 传空串则自动分配 `SC-xxx`（序列原子分配，并发安全）。
   */
  async create(record: StatusChangeRecord, scopeOptions: EvidenceScopeOptions = {}): Promise<void> {
    const db = await ensureDb();
    const id = record.id || (await generateShortId('statusChange'));
    await db.insert(statusChanges).values({
      id,
      entityId: record.entity_id,
      entityType: record.entity_type,
      previousStatus: record.previous_status,
      newStatus: record.new_status,
      reason: record.reason ?? null,
      changedBy: record.changed_by ?? null,
      changedAt: new Date(record.changed_at),
    });
    // 证据正文不可变（append-only）；scope 归属写进独立的投影索引表
    await indexScope(id, record, scopeOptions);
  }

  async createMany(records: StatusChangeRecord[]): Promise<void> {
    if (records.length === 0) return;
    const db = await ensureDb();
    const ids = await Promise.all(
      records.map((r) => (r.id ? Promise.resolve(r.id) : generateShortId('statusChange')))
    );
    await db.insert(statusChanges).values(
      records.map((r, i) => ({
        id: ids[i]!,
        entityId: r.entity_id,
        entityType: r.entity_type,
        previousStatus: r.previous_status,
        newStatus: r.new_status,
        reason: r.reason ?? null,
        changedBy: r.changed_by ?? null,
        changedAt: new Date(r.changed_at),
      }))
    );
    for (const [i, record] of records.entries()) {
      await indexScope(ids[i]!, record, {});
    }
  }

  async deleteById(id: string): Promise<void> {
    const db = await ensureDb();
    await db.delete(statusChanges).where(eq(statusChanges.id, id));
  }

  async deleteByEntityId(entityId: string): Promise<void> {
    const db = await ensureDb();
    await db.delete(statusChanges).where(eq(statusChanges.entityId, entityId));
  }

  async deleteAll(): Promise<void> {
    const db = await ensureDb();
    await db.delete(statusChanges);
  }

  /**
   * 按空间读取证据（历史查询的唯一入口）。
   *
   * 走证据投影索引：索引里 `workspace_id IS NULL`（无法解析归属）或指向别的空间的行
   * **一律不返回**——包括按 `entityId` 的单实体查询，没有「本空间可见」的例外。
   */
  async findByWorkspace(workspaceId: string, entityId?: string): Promise<StatusChangeRecord[]> {
    const db = await ensureDb();
    const rows = entityId
      ? await db.execute(sql`
          SELECT sc.* FROM status_changes sc
          JOIN evidence_scope_index esi
            ON esi.ledger_kind = 'status_change' AND esi.evidence_id = sc.id
          WHERE esi.workspace_id = ${workspaceId} AND sc.entity_id = ${entityId}
          ORDER BY sc.changed_at DESC, sc.seq DESC`)
      : await db.execute(sql`
          SELECT sc.* FROM status_changes sc
          JOIN evidence_scope_index esi
            ON esi.ledger_kind = 'status_change' AND esi.evidence_id = sc.id
          WHERE esi.workspace_id = ${workspaceId}
          ORDER BY sc.changed_at DESC, sc.seq DESC`);
    return (rowsOf(rows) as Array<Record<string, unknown>>).map((r) => ({
      id: String(r.id),
      entity_id: String(r.entity_id),
      entity_type: r.entity_type as StatusChangeRecord['entity_type'],
      previous_status: String(r.previous_status),
      new_status: String(r.new_status),
      reason: (r.reason as string | null) ?? undefined,
      changed_by: (r.changed_by as string | null) ?? undefined,
      changed_at: new Date(String(r.changed_at)).toISOString(),
    }));
  }

  private toRecord(row: typeof statusChanges.$inferSelect): StatusChangeRecord {
    return {
      id: row.id,
      entity_id: row.entityId,
      entity_type: row.entityType as StatusChangeRecord['entity_type'],
      previous_status: row.previousStatus,
      new_status: row.newStatus,
      reason: row.reason ?? undefined,
      changed_by: row.changedBy ?? undefined,
      changed_at: row.changedAt.toISOString(),
    };
  }

}

/**
 * 写 scope 归属投影（独立于证据正文）。
 *
 * 失败安全：账本是留痕而不是门禁（constraint-ledger.ts 既有约定），索引写失败只记日志
 * 不回滚业务写入；后果是该条历史在按空间查询里不可见（fail-closed），而不是串空间。
 */
async function indexScope(
  evidenceId: string,
  record: StatusChangeRecord,
  options: EvidenceScopeOptions,
): Promise<void> {
  try {
    const owner = await resolveEvidenceOwner(
      record.entity_type as EvidenceEntityType,
      record.entity_id,
      { ownerProductId: options.ownerProductId },
    );
    if (!owner) return;
    await writeEvidenceScope('status_change', evidenceId, owner);
  } catch (err) {
    console.error(
      `[evidence-scope] 投影写入失败（证据正文不受影响）: ${record.entity_type}/${record.entity_id}`,
      err instanceof Error ? err.message : err,
    );
  }
}
