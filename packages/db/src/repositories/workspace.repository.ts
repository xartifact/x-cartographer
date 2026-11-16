/**
 * 工作空间仓储 —— 约束空间实体（写入须带 provenance，变更留证据）
 *
 * 设计：docs/design/workspaces-and-product-families.md §2/§3.3；
 * 契约：docs/design/workspaces-implementation-contract.md §3.1。
 *
 * 生命周期谓词都是**集合级**的（「至少保留一个 active」「非空不可删」），
 * 因此删除/归档/恢复统一走 `lockWorkspaceLifecycle()` 的临界区（见 lib/scope.ts）。
 * 不做「先查后写」的两次独立查询：check 与 write 必须处于同一事务。
 */

import { asc, eq, sql } from "drizzle-orm";
import { ensureDb, rowsOf, type DbInstance } from "../db/client";
import { workspaces } from "../db/schema/workspaces";
import { generateShortId } from "../lib/short-id";
import { pgErrorCode } from "../lib/pg-errors";
import { lockWorkspaceLifecycle, scopeCounts } from "../lib/scope";
import { WORKSPACE_ERROR_CODES, type WorkspaceJson, type WorkspaceStatus } from "@x-cartographer/shared";
import { WorkspaceError } from "./workspace-error";

type Row = typeof workspaces.$inferSelect;
type Tx = Parameters<Parameters<DbInstance["transaction"]>[0]>[0];

function toJson(row: Row, counts: { product_count: number; family_count: number }): WorkspaceJson {
  return {
    id: row.id,
    name: row.name,
    note: row.note,
    status: row.status,
    archived_at: row.archivedAt?.toISOString() ?? null,
    provenance: row.provenance,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    family_count: counts.family_count,
    product_count: counts.product_count,
  };
}

export class WorkspaceRepository {
  /** 全部空间 + 计数（发现端点；不需要 scope）。按创建序，保证选择器稳定。 */
  async findAll(): Promise<WorkspaceJson[]> {
    const db = await ensureDb();
    const rows = await db.select().from(workspaces).orderBy(asc(workspaces.createdAt), asc(workspaces.id));
    if (rows.length === 0) return [];
    const counts = rowsOf(
      await db.execute(sql`
        SELECT w.id AS workspace_id,
               (SELECT count(*)::int FROM products p WHERE p.workspace_id = w.id) AS product_count,
               (SELECT count(*)::int FROM product_families f WHERE f.workspace_id = w.id) AS family_count
        FROM workspaces w`),
    );
    const byId = new Map(
      counts.map((c) => [
        String(c.workspace_id),
        {
          product_count: Number(c.product_count ?? 0),
          family_count: Number(c.family_count ?? 0),
        },
      ]),
    );
    return rows.map((row) =>
      toJson(row, byId.get(row.id) ?? { product_count: 0, family_count: 0 }),
    );
  }

  /** 单空间；未知返回 null（全站 GET /:id 的既有语义） */
  async findById(id: string): Promise<WorkspaceJson | null> {
    const db = await ensureDb();
    const [row] = await db.select().from(workspaces).where(eq(workspaces.id, id)).limit(1);
    if (!row) return null;
    return toJson(row, await scopeCounts(db as unknown as Tx, id));
  }

  /** 仅状态（写路径前置校验；避免为读状态拉计数） */
  async statusOf(id: string): Promise<WorkspaceStatus | null> {
    const db = await ensureDb();
    const [row] = await db
      .select({ status: workspaces.status })
      .from(workspaces)
      .where(eq(workspaces.id, id))
      .limit(1);
    return row?.status ?? null;
  }

  async exists(id: string): Promise<boolean> {
    return (await this.statusOf(id)) !== null;
  }

  async create(
    input: { name: string; note?: string; provenance?: WorkspaceJson["provenance"] },
    id?: string,
  ): Promise<string> {
    const db = await ensureDb();
    const newId = id ?? (await generateShortId("workspace"));
    try {
      await db.insert(workspaces).values({
        id: newId,
        name: input.name,
        note: input.note ?? "",
        status: "active",
        provenance: input.provenance ?? "agent_inferred",
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new WorkspaceError(
          WORKSPACE_ERROR_CODES.NAME_TAKEN,
          `空间名称已被占用：${input.name}`,
          409,
        );
      }
      throw err;
    }
    return newId;
  }

  async update(
    id: string,
    input: { name?: string; note?: string; provenance?: WorkspaceJson["provenance"] },
  ): Promise<void> {
    const db = await ensureDb();
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (input.name !== undefined) patch.name = input.name;
    if (input.note !== undefined) patch.note = input.note;
    if (input.provenance !== undefined) patch.provenance = input.provenance;
    try {
      await db.update(workspaces).set(patch).where(eq(workspaces.id, id));
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new WorkspaceError(
          WORKSPACE_ERROR_CODES.NAME_TAKEN,
          `空间名称已被占用：${input.name ?? ""}`,
          409,
        );
      }
      throw err;
    }
  }

  /**
   * 归档：整空间只读。
   *
   * 拒绝把最后一个 active 空间归档——否则系统将没有任何可写的默认落点，
   * 而「创建新空间」本身是全局入口（不依赖既有 active 空间），但用户会先撞上写拒绝。
   * 判定与写入同处 advisory lock 临界区。
   */
  async archive(id: string): Promise<void> {
    const db = await ensureDb();
    await db.transaction(async (tx) => {
      await lockWorkspaceLifecycle(tx as unknown as Tx);
      const [row] = await tx.select().from(workspaces).where(eq(workspaces.id, id)).limit(1);
      if (!row) throw new WorkspaceError(WORKSPACE_ERROR_CODES.NOT_FOUND, "空间不存在", 404);
      if (row.status === "archived") return; // 幂等
      const activeCount = rowsOf(
        await tx.execute(sql`SELECT count(*)::int AS n FROM workspaces WHERE status = 'active'`),
      )[0]?.n;
      if (Number(activeCount ?? 0) <= 1) {
        throw new WorkspaceError(
          WORKSPACE_ERROR_CODES.LAST_ACTIVE,
          "至少要保留一个 active 工作空间，无法归档最后一个",
          409,
        );
      }
      await tx
        .update(workspaces)
        .set({ status: "archived", archivedAt: new Date(), updatedAt: new Date() })
        .where(eq(workspaces.id, id));
    });
  }

  /** 解归档（幂等） */
  async restore(id: string): Promise<void> {
    const db = await ensureDb();
    await db.transaction(async (tx) => {
      await lockWorkspaceLifecycle(tx as unknown as Tx);
      const [row] = await tx.select().from(workspaces).where(eq(workspaces.id, id)).limit(1);
      if (!row) throw new WorkspaceError(WORKSPACE_ERROR_CODES.NOT_FOUND, "空间不存在", 404);
      if (row.status === "active") return;
      await tx
        .update(workspaces)
        .set({ status: "active", archivedAt: null, updatedAt: new Date() })
        .where(eq(workspaces.id, id));
    });
  }

  /**
   * 删除：**仅空空间**（无族、无产品），且不能删掉最后一个 active 空间。
   *
   * 空空间才可删是为了保住证据：产品的证据依赖产品存在性，非空删除会连带
   * 摧毁历史可读性。空间本身没有证据行（它的变更记账属于它自己），所以删除不丢证据线索。
   */
  async delete(id: string): Promise<void> {
    const db = await ensureDb();
    await db.transaction(async (tx) => {
      await lockWorkspaceLifecycle(tx as unknown as Tx);
      const [row] = await tx.select().from(workspaces).where(eq(workspaces.id, id)).limit(1);
      if (!row) return; // 幂等：未知 id 同样 200
      const counts = await scopeCounts(tx as unknown as Tx, id);
      if (counts.product_count > 0 || counts.family_count > 0) {
        throw new WorkspaceError(
          WORKSPACE_ERROR_CODES.NOT_EMPTY,
          `空间内仍有 ${counts.product_count} 个产品 / ${counts.family_count} 个产品族，无法删除`,
          409,
        );
      }
      if (row.status === "active") {
        const activeCount = rowsOf(
          await tx.execute(sql`SELECT count(*)::int AS n FROM workspaces WHERE status = 'active'`),
        )[0]?.n;
        if (Number(activeCount ?? 0) <= 1) {
          throw new WorkspaceError(
            WORKSPACE_ERROR_CODES.LAST_ACTIVE,
            "至少要保留一个 active 工作空间，无法删除最后一个",
            409,
          );
        }
      }
      /**
       * 空间自身的证据投影要先置 NULL 再删空间行。
       *
       * 删掉空间后，指向它的 `evidence_scope_index.workspace_id` 会变成指向不存在空间
       * 的悬空值——任何按现存空间过滤的查询都取不到它，历史就成了**不可读孤儿**，
       * 而设计要求的正是「证据永不丢失」。置 NULL 是明确语义：**无法解析归属**，
       * 因此任何空间都不可见（fail-closed），但索引行与证据正文都完整保留。
       * 只允许空空间删除，故不会有产品的证据受影响。
       */
      await tx.execute(sql`
        UPDATE evidence_scope_index
           SET workspace_id = NULL, resolved_at = now()
         WHERE workspace_id = ${id}`);
      await tx.delete(workspaces).where(eq(workspaces.id, id));
    });
  }
}

/**
 * PG 唯一约束冲突（PgLite 与 postgres-js 都报 23505）。
 *
 * 必须用 `pgErrorCode` 而不是直接读 `err.code`：drizzle 把驱动错误包在
 * `DrizzleQueryError.cause` 里，顶层 `code` 是 undefined、`message` 是
 * `Failed query: insert into ...`（不含 "duplicate key"）。只读顶层会让唯一冲突
 * 掉出 catch 变成 500，并把**表名/列名/参数值**一起回吐给调用方——
 * 与 app.ts 已修的 23503 同类缺陷。
 */
export function isUniqueViolation(err: unknown): boolean {
  if (pgErrorCode(err) === "23505") return true;
  const message = err instanceof Error ? err.message : String(err);
  return /duplicate key value|unique constraint/i.test(message);
}
