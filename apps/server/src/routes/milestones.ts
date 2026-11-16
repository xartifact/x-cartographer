// Milestones REST routes
// 排期模型：里程碑/版本 CRUD + 状态流转

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import {
  generateShortId,
  MilestoneRepository,
  StatusChangeRepository,
  productIdOfMilestone,
  workspaceOfProduct,
} from '@x-cartographer/db';
import {
  WORKSPACE_ERROR_CODES,
  type CreateMilestoneDTO,
  type UpdateMilestoneDTO,
} from '@x-cartographer/shared';
import { recordConstraintWrite } from '../lib/constraint-ledger';
import { requireWorkspace, scopeOf, workspaceError, type ScopeEnv } from '../middleware/workspace-scope';

const milestoneStatusSchema = z.enum(['planned', 'active', 'completed']);

const createMilestoneSchema = z.object({
  product_id: z.string(),
  name: z.string().min(1, '版本名称不能为空'),
  goal: z.string().optional(),
  target_date: z.string().optional(),
  status: milestoneStatusSchema.optional(),
  provenance: z.enum(['human_asserted', 'agent_inferred', 'imported']).optional(),
});

const updateMilestoneSchema = z.object({
  name: z.string().min(1).optional(),
  goal: z.string().optional(),
  target_date: z.string().nullable().optional(),
  status: milestoneStatusSchema.optional(),
  provenance: z.enum(['human_asserted', 'agent_inferred', 'imported']).optional(),
  /**
   * 状态流转理由（入账本）。此前 PATCH 用 `(input as {reason?}).reason` 读它，
   * 但 zod 未声明该键 → 永远 undefined，账本 reason 恒为 null（静默丢弃）。
   */
  reason: z.string().optional(),
});

const milestoneRepo = new MilestoneRepository();
const statusChangeRepo = new StatusChangeRepository();

function toJson(m: {
  id: string;
  projectId: string;
  name: string;
  goal: string;
  targetDate: Date | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: m.id,
    product_id: m.projectId,
    name: m.name,
    goal: m.goal,
    target_date: m.targetDate?.toISOString(),
    status: m.status,
    created_at: m.createdAt.toISOString(),
    updated_at: m.updatedAt.toISOString(),
  };
}

export const milestonesRoutes = new Hono<ScopeEnv>()
  .use('*', requireWorkspace())
  // GET /api/milestones?productId= —— 父产品必须先落本 scope
  .get('/', async (c) => {
    const workspaceId = scopeOf(c);
    const productId = c.req.query('productId');
    if (!productId) return c.json({ error: 'productId required' }, 400);
    if ((await workspaceOfProduct(productId)) !== workspaceId) return c.json([]);
    const milestones = await milestoneRepo.findByProductId(productId);
    return c.json(milestones.map(toJson));
  })
  // POST /api/milestones
  .post('/', zValidator('json', createMilestoneSchema), async (c) => {
    const workspaceId = scopeOf(c);
    const input = c.req.valid('json');
    if ((await workspaceOfProduct(input.product_id)) !== workspaceId) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, '目标产品不在当前工作空间', 403);
    }
    const id = await generateShortId('milestone');
    // 显式映射到 snake_case DTO：仓库按 dto.product_id / dto.target_date 读取，
    // 声明清楚契约，字段增删不再依赖 schema 与 DTO 同名（同 dev-tasks PATCH 范式）。
    const dto: CreateMilestoneDTO = {
      product_id: input.product_id,
      name: input.name,
      goal: input.goal,
      target_date: input.target_date,
      status: input.status,
      provenance: input.provenance,
    };
    await milestoneRepo.create(id, dto);
    // 创建里程碑 = 排期承诺（§4.1 高影响）——直接生效 + 账本留痕（§6.7 方案 B）
    await recordConstraintWrite({
      entityType: 'milestone',
      entityId: id,
      action: `创建版本「${input.name}」（产品 ${input.product_id}）`,
      provenance: input.provenance,
    });
    return c.json({ success: true, id }, 201);
  })
  // PATCH /api/milestones/:id
  .patch('/:id', zValidator('json', updateMilestoneSchema), async (c) => {
    const workspaceId = scopeOf(c);
    const id = c.req.param('id');
    const input = c.req.valid('json');
    const ownerProduct = await productIdOfMilestone(id);
    if (!ownerProduct) return c.json({ error: 'milestone not found' }, 404);
    if ((await workspaceOfProduct(ownerProduct)) !== workspaceId) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, '目标版本不在当前工作空间', 403);
    }
    // 显式映射到 snake_case DTO（reason 只入账本，不落 milestones 表）
    const dto: UpdateMilestoneDTO = {
      name: input.name,
      goal: input.goal,
      target_date: input.target_date,
      status: input.status,
      provenance: input.provenance,
    };
    // 状态流转入账本（P4：每次变更可追溯；Q2 决策——Milestone 是实体，改动必须留痕）
    let previousStatus: string | undefined;
    if (input.status !== undefined) {
      const existing = await milestoneRepo.findById(id);
      if (!existing) return c.json({ error: 'milestone not found' }, 404);
      previousStatus = existing.status;
    }
    await milestoneRepo.update(id, dto);
    if (input.status !== undefined && input.status !== previousStatus) {
      await statusChangeRepo.create({
        id: '',
        entity_id: id,
        entity_type: 'milestone',
        previous_status: previousStatus ?? 'planned',
        new_status: input.status,
        reason: c.req.query('reason') ?? input.reason,
        changed_by: 'api',
        changed_at: new Date().toISOString(),
      });
    }
    return c.json({ success: true });
  })
  // DELETE /api/milestones/:id —— 仅本空间
  .delete('/:id', async (c) => {
    const workspaceId = scopeOf(c);
    const id = c.req.param('id');
    const ownerProduct = await productIdOfMilestone(id);
    if (ownerProduct && (await workspaceOfProduct(ownerProduct)) !== workspaceId) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, '目标版本不在当前工作空间', 403);
    }
    await milestoneRepo.delete(id);
    return c.json({ success: true });
  });
