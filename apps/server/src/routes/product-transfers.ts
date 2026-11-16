// 跨空间产品迁移 routes（P3：预检 + 原子闭包迁移）
//
// 设计：docs/design/workspaces-and-product-families.md §5.3；
// 契约：docs/design/workspaces-implementation-contract.md §3.4。
//
// 两个端点都必须带 scope（源空间由 header 决定）：
// - GET  /api/products/:id/transfer-preflight?targetWorkspaceId=…   （只读，给用户看阻断与闭包）
// - POST /api/product-transfers                                     （单事务，原子闭包）
//
// 迁移提交的 `productIds` 必须**恰好等于**服务端重算的闭包：少 → incomplete_closure，
// 多 → workspace_migration_scope_error。不做静默裁剪——误搬无关产品比失败更糟。

import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { WorkspaceError, commitTransfer, workspaceErrorBody } from "@x-cartographer/db";
import { recordConstraintWrite } from "../lib/constraint-ledger";
import { requireWorkspace, scopeOf, type ScopeEnv } from "../middleware/workspace-scope";

const commitTransferSchema = z
  .object({
    productIds: z.array(z.string().min(1)).min(1),
    targetWorkspaceId: z.string().min(1),
    familyId: z.string().min(1).nullable(),
    reason: z.string().trim().min(1).optional(),
  })
  .strict();

export const productTransfersRoutes = new Hono<ScopeEnv>()
  .use("*", requireWorkspace())
  .onError((err, c) => {
    if (err instanceof WorkspaceError) return c.json(workspaceErrorBody(err), err.status);
    throw err;
  })
  // POST /api/product-transfers —— 原子闭包迁移
  .post("/", zValidator("json", commitTransferSchema), async (c) => {
    const sourceWorkspaceId = scopeOf(c);
    const input = c.req.valid("json");
    const result = await commitTransfer({
      productIds: input.productIds,
      sourceWorkspaceId,
      targetWorkspaceId: input.targetWorkspaceId,
      familyId: input.familyId,
    });
    for (const productId of result.moved_product_ids) {
      await recordConstraintWrite({
        entityType: "product",
        entityId: productId,
        action: `迁移产品 ${productId}：${sourceWorkspaceId} → ${input.targetWorkspaceId}（闭包 ${result.moved_product_ids.length} 个）`,
      });
    }
    return c.json(result);
  });
