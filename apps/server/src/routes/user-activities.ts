// UserActivities REST routes —— 原 journeys 正名（backbone 用户活动）
// docs/design/story-map-redesign.md §3.2

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { UserActivityRepository } from '@x-cartographer/db';

const createUserActivitySchema = z.object({
  productId: z.string(),
  name: z.string(),
  description: z.string().optional(),
  order: z.number().optional(),
  provenance: z.enum(['human_asserted', 'agent_inferred', 'imported']).optional(),
});

const updateUserActivitySchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  order: z.number().optional(),
});

import { generateShortId, productIdOfActivity, workspaceOfProduct } from '@x-cartographer/db';
import { recordConstraintWrite } from '../lib/constraint-ledger';
import { requireWorkspace, scopeOf, workspaceError, type ScopeEnv } from '../middleware/workspace-scope';
import { WORKSPACE_ERROR_CODES } from '@x-cartographer/shared';

const userActivityRepo = new UserActivityRepository();

export const userActivitiesRoutes = new Hono<ScopeEnv>()
  .use('*', requireWorkspace())
  // GET /api/user-activities?productId= —— 只返回本空间产品的活动
  .get('/', async (c) => {
    const workspaceId = scopeOf(c);
    const productId = c.req.query('productId');
    if (!productId) return c.json({ error: 'productId required' }, 400);
    // 父 ID 必须先在本 scope 内：跨空间返回空数组，不泄露该产品存在
    if ((await workspaceOfProduct(productId)) !== workspaceId) return c.json([]);
    return c.json(await userActivityRepo.findByProductId(productId));
  })
  // GET /api/user-activities/:id —— 跨空间 200 + null
  .get('/:id', async (c) => {
    const workspaceId = scopeOf(c);
    const activityId = c.req.param('id');
    const productId = await productIdOfActivity(activityId);
    if (!productId || (await workspaceOfProduct(productId)) !== workspaceId) return c.json(null);
    return c.json(await userActivityRepo.findById(activityId));
  })
  // POST /api/user-activities
  .post('/', zValidator('json', createUserActivitySchema), async (c) => {
    const workspaceId = scopeOf(c);
    const input = c.req.valid('json');
    if ((await workspaceOfProduct(input.productId)) !== workspaceId) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, '目标产品不在当前工作空间', 403);
    }
    const id = await generateShortId('userActivity');
    await userActivityRepo.create(id, {
      product_id: input.productId,
      name: input.name,
      description: input.description,
      order: input.order,
      // provenance 此前被丢掉：schema 收了它，路由却没传给仓库，
      // 人类显式登记的活动被静默记为 agent_inferred（同 ADR 路由曾有的 bug）。
      provenance: input.provenance,
    });
    // 创建活动 = 增加一条意图结构（§4.1 高影响）——直接生效 + 账本留痕（§6.7 方案 B）
    await recordConstraintWrite({
      entityType: 'user_activity',
      entityId: id,
      action: `创建活动「${input.name}」（产品 ${input.productId}）`,
      provenance: input.provenance,
    });
    return c.json({ success: true, id }, 201);
  })
  // PATCH /api/user-activities/:id
  .patch('/:id', zValidator('json', updateUserActivitySchema), async (c) => {
    const workspaceId = scopeOf(c);
    const activityId = c.req.param('id');
    const ownerProduct = await productIdOfActivity(activityId);
    if (!ownerProduct) return c.json({ success: true }); // 幂等：不存在同样 200
    if ((await workspaceOfProduct(ownerProduct)) !== workspaceId) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, '目标活动不在当前工作空间', 403);
    }
    const input = c.req.valid('json');
    // 显式映射到 UpdateUserActivityDTO：不再直接透传 zod 输出，
    // schema 增字段时不会绕过仓库的字段契约静默落到 updateData。
    await userActivityRepo.update(activityId, {
      name: input.name,
      description: input.description,
      order: input.order,
    });
    return c.json({ success: true });
  })
  // DELETE /api/user-activities/:id
  .delete('/:id', async (c) => {
    const workspaceId = scopeOf(c);
    const activityId = c.req.param('id');
    const ownerProduct = await productIdOfActivity(activityId);
    if (ownerProduct && (await workspaceOfProduct(ownerProduct)) !== workspaceId) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, '目标活动不在当前工作空间', 403);
    }
    await userActivityRepo.delete(activityId);
    return c.json({ success: true });
  });
