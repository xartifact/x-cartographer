// 产品族 REST routes
//
// 设计：docs/design/workspaces-and-product-families.md §2/§3.3（P2 族管理与分类）；
// 契约：docs/design/workspaces-implementation-contract.md §3.2。
//
// **Family 不在豁免列表里**：连 list 与 GET /:id 都必须带 X-Workspace-Id。
// 族的存在性与成员数本身就是空间内容——跨空间可见会泄露「别的空间在做什么产品」。
//
// 归档语义（设计定死）：保留成员 `family_id` 与历史；**禁止新增成员**；允许显式移出；
// 成员产品本身仍可正常编辑（族只是分类，不是门禁）。

import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  ProductFamilyRepository,
  WorkspaceError,
  workspaceErrorBody,
} from "@x-cartographer/db";
import { recordConstraintWrite } from "../lib/constraint-ledger";
import { requireWorkspace, scopeOf, type ScopeEnv } from "../middleware/workspace-scope";

const provenanceSchema = z.enum(["human_asserted", "agent_inferred", "imported"]);

const createFamilySchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    note: z.string().max(2000).optional(),
    provenance: provenanceSchema.optional(),
  })
  .strict();

const updateFamilySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    note: z.string().max(2000).optional(),
  })
  .strict();

const repo = new ProductFamilyRepository();

export const productFamiliesRoutes = new Hono<ScopeEnv>()
  .use("*", requireWorkspace())
  .onError((err, c) => {
    if (err instanceof WorkspaceError) return c.json(workspaceErrorBody(err), err.status);
    throw err;
  })
  // GET /api/product-families[?includeArchived=true]
  .get("/", async (c) => {
    const includeArchived = c.req.query("includeArchived") === "true";
    return c.json(await repo.listInWorkspace(scopeOf(c), { includeArchived }));
  })
  // POST /api/product-families
  .post("/", zValidator("json", createFamilySchema), async (c) => {
    const workspaceId = scopeOf(c);
    const input = c.req.valid("json");
    const id = await repo.create(workspaceId, input);
    await recordConstraintWrite({
      entityType: "product_family",
      entityId: id,
      action: `创建产品族「${input.name}」（空间 ${workspaceId}）`,
      provenance: input.provenance,
    });
    return c.json({ success: true, id }, 201);
  })
  // GET /api/product-families/:id —— 跨空间返回 200 + null（不泄露存在性）
  .get("/:id", async (c) => {
    return c.json(await repo.findByIdInWorkspace(c.req.param("id"), scopeOf(c)));
  })
  // PATCH /api/product-families/:id
  .patch("/:id", zValidator("json", updateFamilySchema), async (c) => {
    const workspaceId = scopeOf(c);
    const id = c.req.param("id");
    if (!(await repo.findByIdInWorkspace(id, workspaceId))) {
      return c.json(
        { error: { code: "workspace_mismatch", message: `产品族 ${id} 不在当前工作空间` } },
        403,
      );
    }
    const input = c.req.valid("json");
    await repo.update(id, workspaceId, input);
    await recordConstraintWrite({
      entityType: "product_family",
      entityId: id,
      action: `更新产品族 ${id}`,
    });
    return c.json({ success: true });
  })
  // POST /api/product-families/:id/archive —— 保成员、禁新增、可移出
  .post("/:id/archive", async (c) => {
    const workspaceId = scopeOf(c);
    const id = c.req.param("id");
    if (!(await repo.findByIdInWorkspace(id, workspaceId))) {
      return c.json(
        { error: { code: "workspace_mismatch", message: `产品族 ${id} 不在当前工作空间` } },
        403,
      );
    }
    await repo.setStatus(id, workspaceId, "archived");
    await recordConstraintWrite({
      entityType: "product_family",
      entityId: id,
      action: `归档产品族 ${id}（保留成员归属与历史）`,
    });
    return c.json({ success: true });
  })
  // POST /api/product-families/:id/restore
  .post("/:id/restore", async (c) => {
    const workspaceId = scopeOf(c);
    const id = c.req.param("id");
    if (!(await repo.findByIdInWorkspace(id, workspaceId))) {
      return c.json(
        { error: { code: "workspace_mismatch", message: `产品族 ${id} 不在当前工作空间` } },
        403,
      );
    }
    await repo.setStatus(id, workspaceId, "active");
    await recordConstraintWrite({
      entityType: "product_family",
      entityId: id,
      action: `解归档产品族 ${id}`,
    });
    return c.json({ success: true });
  })
  // DELETE /api/product-families/:id —— 仅无成员
  .delete("/:id", async (c) => {
    await repo.delete(c.req.param("id"), scopeOf(c));
    return c.json({ success: true });
  });
