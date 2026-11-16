// Status changes REST routes
// 来源: statusRouter (tRPC) → Hono

import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import {
  StatusChangeRepository,
  productRelationshipRepository,
  resolveEvidenceOwner,
  evidenceBelongsToWorkspace,
  type EvidenceEntityType,
} from "@x-cartographer/db";
import { WORKSPACE_ERROR_CODES } from "@x-cartographer/shared";
import { isConstraintRatified, recordConstraintRatification } from "../lib/constraint-ledger";
import type { ConstraintLedgerEntityType } from "@x-cartographer/shared";
import { requireWorkspace, scopeOf, workspaceError, type ScopeEnv } from "../middleware/workspace-scope";

const ratifySchema = z.object({
  entityId: z.string(),
  entityType: z.enum([
    "story",
    "system_module",
    "user_activity",
    "product",
    "user_task",
    "milestone",
  ]),
  /** 追认理由必填——无理由的追认等于自我许可（§4.4 核心约束） */
  reason: z.string().min(1),
  changedBy: z.string().optional(),
});

const createStatusChangeSchema = z.object({
  entityId: z.string(),
  // 与 shared StatusChangeRecord['entity_type'] 一致（约束账本实体见 constraint-ledger.ts）
  entityType: z.enum([
    "task",
    "story",
    "adr",
    "milestone",
    "system_module",
    "user_activity",
    "product",
    "user_task",
  ]),
  previousStatus: z.string(),
  newStatus: z.string(),
  reason: z.string().optional(),
  changedBy: z.string().optional(),
});

const statusChangeRepo = new StatusChangeRepository();

/**
 * 既有实体类型的账本读取 + 关系事件投影。
 *
 * 关系事件存在专用 `product_relationship_events`（含前后快照与 revision），
 * 通过本统一入口读取。关系 ID 前缀 REL-，与其他实体 ID 不重叠，故合并而非覆盖。
 * 事件写入只能经关系路由的事务；`POST /api/status-changes` 的 entityType 枚举
 * 不含 product_relationship，无法伪造。
 */
async function historyFor(entityId: string, workspaceId: string) {
  // 关系事件只在专用表；其余实体只在 status_changes。两者 ID 空间不重叠，
  // 因此先试关系，未命中再走原账本——不做跨表合并排序。
  // 两条路径都按证据投影索引过滤：不可解析归属（workspace_id IS NULL）同样不可见。
  const relationships = await productRelationshipRepository.historyFor(entityId);
  if (relationships.length) {
    const ids = relationships.map((r) => r.id);
    const inScope = await evidenceBelongsToWorkspace("relationship_event", ids, workspaceId);
    return inScope ? relationships : [];
  }
  return statusChangeRepo.findByWorkspace(workspaceId, entityId);
}

export const statusChangesRoutes = new Hono<ScopeEnv>()
  .use("*", requireWorkspace())
  /**
   * GET /api/status-changes?entityId=
   *
   * scope 由**证据投影索引**决定（evidence_scope_index），不按 entity_id 猜归属：
   * 索引里 `workspace_id IS NULL`（无法解析）或指向别的空间的行一律不返回——
   * 包括带 entityId 的单实体查询，没有「本空间可见」的例外。
   */
  .get("/", async (c) => {
    const workspaceId = scopeOf(c);
    const entityId = c.req.query("entityId");
    if (entityId) return c.json(await historyFor(entityId, workspaceId));
    return c.json(await statusChangeRepo.findByWorkspace(workspaceId));
  })
  // POST /api/status-changes
  .post("/", zValidator("json", createStatusChangeSchema), async (c) => {
    const workspaceId = scopeOf(c);
    const input = c.req.valid("json");
    // 实体必须先落本 scope：否则会为外域实体写一条本空间可见的证据
    const owner = await resolveEvidenceOwner(
      input.entityType as EvidenceEntityType,
      input.entityId,
      { ownerProductId: c.req.query("productId") ?? null },
    );
    if (!owner || owner.workspace_id !== workspaceId) {
      return workspaceError(
        c,
        WORKSPACE_ERROR_CODES.MISMATCH,
        "证据所指实体不在当前工作空间（或归属无法解析）",
        403,
      );
    }
    if (input.entityType === "adr")
      return c.json(
        {
          error: "use_adr_status",
          detail: "ADR 状态记录必须通过 /api/adr-records/:id/status 写入",
        },
        400,
      );
    await statusChangeRepo.create({
      id: "",
      entity_id: input.entityId,
      entity_type: input.entityType,
      previous_status: input.previousStatus,
      new_status: input.newStatus,
      reason: input.reason,
      changed_by: input.changedBy,
      changed_at: new Date().toISOString(),
    });
    return c.json({ success: true }, 201);
  })
  // POST /api/status-changes/ratify —— 约束写入的人事追认（§6.7 方案 B）
  // 幂等性弱校验：已追认则 409（重复追认是流程错误，不是新事实）
  .post("/ratify", zValidator("json", ratifySchema), async (c) => {
    const workspaceId = scopeOf(c);
    const input = c.req.valid("json");
    const ratifyOwner = await resolveEvidenceOwner(
      input.entityType as EvidenceEntityType,
      input.entityId,
      { ownerProductId: c.req.query("productId") ?? null },
    );
    if (!ratifyOwner || ratifyOwner.workspace_id !== workspaceId) {
      return workspaceError(
        c,
        WORKSPACE_ERROR_CODES.MISMATCH,
        "追认目标不在当前工作空间（或归属无法解析）",
        403,
      );
    }
    const ratified = await isConstraintRatified(input.entityId);
    if (ratified) {
      return c.json({ error: "该实体已追认，重复追认是流程错误" }, 409);
    }
    await recordConstraintRatification({
      entityType: input.entityType,
      entityId: input.entityId,
      reason: input.reason,
      changedBy: input.changedBy,
    });
    return c.json({ success: true });
  });
