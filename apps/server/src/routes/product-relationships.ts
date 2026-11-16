// Product relationships REST routes（docs/design/product-portfolio.md §4/§6，切片 A）
//
// 契约要点：
// - 输入 camelCase，输出 snake_case（仓库层已映射）；
// - 未知 id 返回 200 + null（与全站 GET /:id 一致），CLI 负责变成可读错误；
// - 写路径要求幂等键（`idempotencyKey`），重放返回原结果、不追加事件；
// - 关系写入**不**套用任务 DAG 规则，允许双向与环；
// - 关系事件只写专用表，本路由不暴露事件写入口。

import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  ProductRelationshipError,
  productRelationshipRepository,
  relationshipErrorBody,
} from "@x-cartographer/db";
import { getProductRepository, workspaceOfProduct } from "@x-cartographer/db";
import {
  PRODUCT_RELATIONSHIP_KINDS,
  PRODUCT_RELATIONSHIP_STATUSES,
  WORKSPACE_ERROR_CODES,
} from "@x-cartographer/shared";
import {
  requireWorkspace,
  scopeOf,
  workspaceError,
  type ScopeEnv,
} from "../middleware/workspace-scope";

const provenanceSchema = z.enum(["human_asserted", "agent_inferred", "imported"]);
// zod v4 从 tuple 推断字面量联合：数组常量直接喂 z.enum 即可，无需 as 断言。
const kindSchema = z.enum([...PRODUCT_RELATIONSHIP_KINDS]);
const statusSchema = z.enum([...PRODUCT_RELATIONSHIP_STATUSES]);

const createSchema = z
  .object({
    consumerProductId: z.string().min(1),
    providerProductId: z.string().min(1),
    kind: kindSchema,
    name: z.string().trim().min(1),
    description: z.string().optional(),
    status: statusSchema.optional(),
    basis: z.string().min(1),
    provenance: provenanceSchema.optional(),
    reason: z.string().trim().min(1),
    changedBy: z.string().optional(),
    idempotencyKey: z.string().trim().min(1),
  })
  .strict();

const updateSchema = z
  .object({
    description: z.string().optional(),
    basis: z.string().min(1).optional(),
    /** 只允许提升为 active；撤销走 retire 端点 */
    status: z.literal("active").optional(),
    expectedRevision: z.number().int().positive(),
    provenance: provenanceSchema.optional(),
    reason: z.string().trim().min(1),
    changedBy: z.string().optional(),
    idempotencyKey: z.string().trim().min(1),
  })
  .strict();

const retireSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    reason: z.string().trim().min(1),
    changedBy: z.string().optional(),
    idempotencyKey: z.string().trim().min(1),
  })
  .strict();

const listQuerySchema = z.object({
  productId: z.string().optional(),
  direction: z.enum(["outgoing", "incoming", "both"]).optional(),
  kind: kindSchema.optional(),
  status: z.enum([...PRODUCT_RELATIONSHIP_STATUSES, "all"]).optional(),
});


export const productRelationshipsRoutes = new Hono<ScopeEnv>()
  .use("*", requireWorkspace())
  // GET /api/product-relationships?productId=&direction=&kind=&status=
  .get("/", async (c) => {
    const workspaceId = scopeOf(c);
    const parsed = listQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_query" }, 400);
    // 按 productId 过滤时，该产品必须在本空间；否则只返回空（不泄露外域网络）
    if (parsed.data.productId) {
      if ((await workspaceOfProduct(parsed.data.productId)) !== workspaceId) return c.json([]);
    }
    return c.json(await productRelationshipRepository.list(parsed.data, workspaceId));
  })
  // GET /api/product-relationships/:id —— 未知或跨空间返回 200 + null
  .get("/:id", async (c) => {
    const workspaceId = scopeOf(c);
    const id = c.req.param("id");
    if (!(await productRelationshipRepository.belongsToWorkspace(id, workspaceId))) return c.json(null);
    return c.json(await productRelationshipRepository.findById(id));
  })
  // POST /api/product-relationships
  .post("/", zValidator("json", createSchema), async (c) => {
    const workspaceId = scopeOf(c);
    const input = c.req.valid("json");
    // 两端都必须属本空间：跨空间关系首期禁止（设计 §3.2）。
    // 但要区分「产品根本不存在」——那种情况应保持既有 400 foreign_key_violation，
    // 不要让 scope 检查把「id 写错」误报成「越界」。
    const productRepo = getProductRepository();
    for (const productId of [input.consumerProductId, input.providerProductId]) {
      if ((await workspaceOfProduct(productId)) === workspaceId) continue;
      if (await productRepo.existsAnywhere(productId)) {
        return workspaceError(
          c,
          WORKSPACE_ERROR_CODES.MISMATCH,
          "关系两端必须都在当前工作空间（首期禁止跨空间关系）",
          403,
        );
      }
    }
    try {
      const result = await productRelationshipRepository.create({
        // 声明 scope：仓储在闭包锁内重验两端归属（路由层校验可能已陈旧）
        workspace_id: workspaceId,
        consumer_product_id: input.consumerProductId,
        provider_product_id: input.providerProductId,
        kind: input.kind,
        name: input.name,
        description: input.description,
        status: input.status,
        basis: input.basis,
        provenance: input.provenance,
        reason: input.reason,
        changed_by: input.changedBy,
        idempotency_key: input.idempotencyKey,
      });
      // 重复关系是**命中已有记录**，不是新资源：201 会诱导调用方以为新建了
      return c.json(
        { success: true, id: result.relationship.id, ...result },
        result.duplicate ? 200 : 201,
      );
    } catch (err) {
      if (err instanceof ProductRelationshipError)
        return c.json(relationshipErrorBody(err), err.status);
      throw err;
    }
  })
  // PATCH /api/product-relationships/:id
  .patch("/:id", zValidator("json", updateSchema), async (c) => {
    const workspaceId = scopeOf(c);
    const input = c.req.valid("json");
    if (!(await productRelationshipRepository.belongsToWorkspace(c.req.param("id"), workspaceId))) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, "目标关系不在当前工作空间", 403);
    }
    try {
      const result = await productRelationshipRepository.update(c.req.param("id"), {
        description: input.description,
        basis: input.basis,
        status: input.status,
        expected_revision: input.expectedRevision,
        provenance: input.provenance,
        reason: input.reason,
        changed_by: input.changedBy,
        idempotency_key: input.idempotencyKey,
      });
      return c.json({ success: true, id: result.relationship.id, ...result });
    } catch (err) {
      if (err instanceof ProductRelationshipError)
        return c.json(relationshipErrorBody(err), err.status);
      throw err;
    }
  })
  // POST /api/product-relationships/:id/retire —— 无物理删除
  .post("/:id/retire", zValidator("json", retireSchema), async (c) => {
    const workspaceId = scopeOf(c);
    const input = c.req.valid("json");
    if (!(await productRelationshipRepository.belongsToWorkspace(c.req.param("id"), workspaceId))) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, "目标关系不在当前工作空间", 403);
    }
    try {
      const result = await productRelationshipRepository.retire(c.req.param("id"), {
        expected_revision: input.expectedRevision,
        reason: input.reason,
        changed_by: input.changedBy,
        idempotency_key: input.idempotencyKey,
      });
      return c.json({ success: true, id: result.relationship.id, ...result });
    } catch (err) {
      if (err instanceof ProductRelationshipError)
        return c.json(relationshipErrorBody(err), err.status);
      throw err;
    }
  });
