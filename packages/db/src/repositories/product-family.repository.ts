/**
 * 产品族仓储 —— 空间内的生态归属（扁平、不嵌套、只属一个空间）
 *
 * 设计：docs/design/workspaces-and-product-families.md §2/§3.3；
 * 契约：docs/design/workspaces-implementation-contract.md §3.2。
 *
 * **每个方法都要求 scope**（族不在豁免列表里）：连 list 与 findById 都必须带工作空间，
 * 因为族的存在性本身就是空间内容，跨空间可见会泄露「别的空间在做什么产品」。
 *
 * 归档语义（设计定死，不留待确认）：保留成员的 `family_id` 与历史，**禁止新增成员**，
 * 允许显式移出，成员产品本身仍可正常编辑。
 */

import { and, asc, eq, sql } from "drizzle-orm";
import { ensureDb, rowsOf } from "../db/client";
import { productFamilies } from "../db/schema/product-families";
import { generateShortId } from "../lib/short-id";
import {
  WORKSPACE_ERROR_CODES,
  type ProductFamilyJson,
  type WorkspaceStatus,
} from "@x-cartographer/shared";
import { WorkspaceError } from "./workspace-error";
import { isUniqueViolation } from "./workspace.repository";

type Row = typeof productFamilies.$inferSelect;

function toJson(row: Row, productCount: number): ProductFamilyJson {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    name: row.name,
    note: row.note,
    status: row.status,
    archived_at: row.archivedAt?.toISOString() ?? null,
    provenance: row.provenance,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    product_count: productCount,
  };
}

export type FamilyWriteDb =
  | Awaited<ReturnType<typeof ensureDb>>
  | Parameters<Parameters<Awaited<ReturnType<typeof ensureDb>>["transaction"]>[0]>[0];

export class ProductFamilyRepository {
  /** 当前空间的族（缺省只返回 active；`includeArchived` 才含归档族） */
  async listInWorkspace(
    workspaceId: string,
    options: { includeArchived?: boolean } = {},
  ): Promise<ProductFamilyJson[]> {
    const db = await ensureDb();
    const rows = await db
      .select()
      .from(productFamilies)
      .where(
        options.includeArchived
          ? eq(productFamilies.workspaceId, workspaceId)
          : and(eq(productFamilies.workspaceId, workspaceId), eq(productFamilies.status, "active")),
      )
      .orderBy(asc(productFamilies.createdAt), asc(productFamilies.id));
    if (rows.length === 0) return [];
    const counts = rowsOf(
      await db.execute(sql`
        SELECT f.id AS family_id, (SELECT count(*)::int FROM products p WHERE p.family_id = f.id) AS n
        FROM product_families f WHERE f.workspace_id = ${workspaceId}`),
    );
    const byId = new Map(counts.map((c) => [String(c.family_id), Number(c.n ?? 0)]));
    return rows.map((row) => toJson(row, byId.get(row.id) ?? 0));
  }

  /** 单族；跨空间 → null（不泄露存在性，与全站 GET /:id 语义一致） */
  async findByIdInWorkspace(id: string, workspaceId: string): Promise<ProductFamilyJson | null> {
    const db = await ensureDb();
    const [row] = await db
      .select()
      .from(productFamilies)
      .where(and(eq(productFamilies.id, id), eq(productFamilies.workspaceId, workspaceId)))
      .limit(1);
    if (!row) return null;
    const n = rowsOf(
      await db.execute(sql`SELECT count(*)::int AS n FROM products WHERE family_id = ${id}`),
    )[0]?.n;
    return toJson(row, Number(n ?? 0));
  }

  /** 内部用：不论空间取原始行（仅仓储内部校验用，不对外暴露） */
  async findRow(id: string): Promise<Row | null> {
    const db = await ensureDb();
    const [row] = await db
      .select()
      .from(productFamilies)
      .where(eq(productFamilies.id, id))
      .limit(1);
    return row ?? null;
  }

  /** 事务内读族（写路径校验用，复用同一连接） */
  async findRowTx(db: FamilyWriteDb, id: string): Promise<Row | null> {
    const [row] = await db
      .select()
      .from(productFamilies)
      .where(eq(productFamilies.id, id))
      .limit(1);
    return row ?? null;
  }

  async create(
    workspaceId: string,
    input: { name: string; note?: string; provenance?: ProductFamilyJson["provenance"] },
  ): Promise<string> {
    const db = await ensureDb();
    const id = await generateShortId("productFamily");
    try {
      await db.insert(productFamilies).values({
        id,
        workspaceId,
        name: input.name,
        note: input.note ?? "",
        status: "active",
        provenance: input.provenance ?? "agent_inferred",
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new WorkspaceError(
          WORKSPACE_ERROR_CODES.FAMILY_NAME_TAKEN,
          `该空间已存在同名产品族：${input.name}`,
          409,
        );
      }
      throw err;
    }
    return id;
  }

  async update(
    id: string,
    workspaceId: string,
    input: { name?: string; note?: string },
  ): Promise<void> {
    const db = await ensureDb();
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (input.name !== undefined) patch.name = input.name;
    if (input.note !== undefined) patch.note = input.note;
    try {
      await db
        .update(productFamilies)
        .set(patch)
        .where(and(eq(productFamilies.id, id), eq(productFamilies.workspaceId, workspaceId)));
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new WorkspaceError(
          WORKSPACE_ERROR_CODES.FAMILY_NAME_TAKEN,
          `该空间已存在同名产品族：${input.name ?? ""}`,
          409,
        );
      }
      throw err;
    }
  }

  async setStatus(id: string, workspaceId: string, status: WorkspaceStatus): Promise<void> {
    const db = await ensureDb();
    await db
      .update(productFamilies)
      .set({
        status,
        archivedAt: status === "archived" ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(and(eq(productFamilies.id, id), eq(productFamilies.workspaceId, workspaceId)));
  }

  /**
   * 删除：仅当无成员。
   *
   * 不留「级联清空成员 family_id」的路径——那会**静默改写**多个产品的分类，
   * 违反「族归档保成员」的同一原则。用户要清空就先显式移出。
   */
  /**
   * 删除：仅当无成员。
   *
   * 成员计数与删除必须在**同一事务**内完成：`products.family_id` 没有外键
   * （族删除前必须先移空成员，外键只会把可读的 409 变成不可读的 23503），
   * 因此「先 count 再 delete」会与并发「产品加入该族」竞态，留下指向已删族的悬空引用。
   * 事务 + `FOR UPDATE` 锁族行：加入族要写族状态（校验 active），必然先读同一行。
   */
  async delete(id: string, workspaceId: string): Promise<void> {
    const db = await ensureDb();
    await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(productFamilies)
        .where(and(eq(productFamilies.id, id), eq(productFamilies.workspaceId, workspaceId)))
        .limit(1)
        .for("update");
      if (!row) return; // 幂等（未知/跨空间都无副作用）
      const n = Number(
        rowsOf(
          await tx.execute(sql`SELECT count(*)::int AS n FROM products WHERE family_id = ${id}`),
        )[0]?.n ?? 0,
      );
      if (n > 0) {
        throw new WorkspaceError(
          WORKSPACE_ERROR_CODES.FAMILY_NOT_EMPTY,
          `产品族仍有 ${n} 个成员产品，无法删除（可先移出成员或归档该族）`,
          409,
        );
      }
      await tx
        .delete(productFamilies)
        .where(and(eq(productFamilies.id, id), eq(productFamilies.workspaceId, workspaceId)));
    });
  }
}

/** 单例（与 product repo 同风格） */
let familyRepo: ProductFamilyRepository | null = null;
export function getProductFamilyRepository(): ProductFamilyRepository {
  if (!familyRepo) familyRepo = new ProductFamilyRepository();
  return familyRepo;
}
