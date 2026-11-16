// 工作空间 REST routes（发现 + 管理，**不**需要 X-Workspace-Id）
//
// 设计：docs/design/workspaces-and-product-families.md §2/§3.3；
// 契约：docs/design/workspaces-implementation-contract.md §3.1。
//
// 为什么这一组是全局入口：空间的**发现**本身就是「我有哪些空间」这个问题，
// 它无法在某个空间内回答；管理入口的目标空间由路径 id 决定，与调用方当前 scope 无关。
// 这是设计 §4.1 明确允许的豁免，不是遗漏。
//
// 但注意：豁免不等于「可以读业务数据」。这些端点只返回空间自身与其计数，
// 不返回任何产品/故事/任务内容。

import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  WorkspaceRepository,
  WorkspaceError,
  workspaceErrorBody,
} from "@x-cartographer/db";
import { recordConstraintWrite } from "../lib/constraint-ledger";

const provenanceSchema = z.enum(["human_asserted", "agent_inferred", "imported"]);

/** 严格对象：未知键 400，而不是被静默吞掉（本项目最高频缺陷类型） */
const createWorkspaceSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    note: z.string().max(2000).optional(),
    provenance: provenanceSchema.optional(),
  })
  .strict();

const updateWorkspaceSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    note: z.string().max(2000).optional(),
    provenance: provenanceSchema.optional(),
  })
  .strict();

const repo = new WorkspaceRepository();

export const workspacesRoutes = new Hono()
  .onError((err, c) => {
    if (err instanceof WorkspaceError) return c.json(workspaceErrorBody(err), err.status);
    throw err;
  })
  // GET /api/workspaces —— 发现：全部空间 + 计数（供切换器/首次进入使用）
  .get("/", async (c) => c.json(await repo.findAll()))
  // POST /api/workspaces
  .post("/", zValidator("json", createWorkspaceSchema), async (c) => {
    const input = c.req.valid("json");
    const id = await repo.create(input);
    // 空间是约束空间实体（domain-model.md §3）：创建属于高影响写入，须留证据
    await recordConstraintWrite({
      entityType: "workspace",
      entityId: id,
      action: `创建（空间）「${input.name}」`,
      provenance: input.provenance,
    });
    return c.json({ success: true, id }, 201);
  })
  // GET /api/workspaces/:id —— 未知返回 200 + null（全站 GET /:id 语义）
  .get("/:id", async (c) => c.json((await repo.findById(c.req.param("id"))) ?? null))
  // PATCH /api/workspaces/:id —— 改名/备注；不改状态（归档走 archive/restore）
  .patch("/:id", zValidator("json", updateWorkspaceSchema), async (c) => {
    const id = c.req.param("id");
    if (!(await repo.exists(id))) {
      return c.json(
        { error: { code: "workspace_not_found", message: `工作空间 ${id} 不存在` } },
        404,
      );
    }
    const input = c.req.valid("json");
    await repo.update(id, input);
    await recordConstraintWrite({
      entityType: "workspace",
      entityId: id,
      action: `更新（空间）${id}`,
      provenance: input.provenance,
    });
    return c.json({ success: true });
  })
  // POST /api/workspaces/:id/archive —— 整空间只读（至少保留一个 active）
  .post("/:id/archive", async (c) => {
    const id = c.req.param("id");
    await repo.archive(id);
    await recordConstraintWrite({
      entityType: "workspace",
      entityId: id,
      action: `归档（空间）${id}`,
    });
    return c.json({ success: true });
  })
  // POST /api/workspaces/:id/restore —— 解归档
  .post("/:id/restore", async (c) => {
    const id = c.req.param("id");
    await repo.restore(id);
    await recordConstraintWrite({
      entityType: "workspace",
      entityId: id,
      action: `解归档（空间）${id}`,
    });
    return c.json({ success: true });
  })
  // DELETE /api/workspaces/:id —— 仅空空间（无族、无产品）且非最后一个 active
  .delete("/:id", async (c) => {
    const id = c.req.param("id");
    await repo.delete(id);
    return c.json({ success: true });
  });
