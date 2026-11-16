// SystemModules REST routes —— 系统模块目录（一等实体，0006 起）
// docs/design/domain-model.md §6.4：模块是"结构认知"，独立于 ADR 日志维护；
// ADR 通过 module_ids 标注涉及范围，但模块定义只在 system_modules 表。

import { Hono, type Context } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { SystemModuleRepository, workspaceOfProduct } from '@x-cartographer/db';
import { WORKSPACE_ERROR_CODES } from '@x-cartographer/shared';
import { recordConstraintWrite } from '../lib/constraint-ledger';
import { findCycleThrough } from '../lib/graph';
import { requireWorkspace, scopeOf, workspaceError, type ScopeEnv } from '../middleware/workspace-scope';

/**
 * 模块 id 是人类可读稳定 slug（§3.6）：小写字母/数字/连字符，
 * 不用随机 id —— 它会被 principles.module_ids 与 Story/Task.affected_modules 反复引用，
 * Agent 需要能直接拼出/记住。故此处**不做** short-id 序列生成。
 *
 * 作用域是产品（0009 起复合主键 (product_id, id)）：slug 只在所属产品目录内唯一。
 * 故 detail/delete 必须带 productId —— 单凭 slug 无从定位（`cli` 在多个产品下是不同模块）。
 */
const moduleIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'id 必须是小写 slug（字母/数字/连字符，如 web-spa）');


/** 模块身份是 (产品, slug)：detail/delete 必须带产品上下文才能定位 */
const productQuerySchema = z.object({ productId: z.string().min(1) });

const upsertSystemModuleSchema = z.object({
  id: moduleIdSchema,
  product_id: z.string(),
  name: z.string().min(1),
  path: z.string().optional(),
  responsibility: z.string().optional(),
  depends_on: z.array(moduleIdSchema).default([]),
  provenance: z.enum(['human_asserted', 'agent_inferred', 'imported']).optional(),
});

/** PATCH fields are optional; identity belongs in the product query context. */
const patchSystemModuleSchema = z
  .object({
    name: z.string().min(1).optional(),
    path: z.string().optional(),
    responsibility: z.string().optional(),
    depends_on: z.array(moduleIdSchema).optional(),
    provenance: z.enum(['human_asserted', 'agent_inferred', 'imported']).optional(),
  })
  .refine((input) => Object.keys(input).length > 0, '至少提供一个要更新的字段');
 

async function validateModuleDependencies(productId: string, id: string, dependsOn: string[]) {
  const catalog = await moduleRepo.findByProductId(productId);
  const known = new Set(catalog.map((module) => module.id));
  const unknownDeps = dependsOn.filter((dependency) => !known.has(dependency) && dependency !== id);
  if (unknownDeps.length > 0) {
    return {
      error: 'unknown_module_dependency',
      detail:
        `依赖了目录中不存在的模块：${unknownDeps.join(', ')}。` +
        `domain-model §5「无悬空」：模块依赖必须指向本产品目录内的真实模块。`,
    };
  }
  if (dependsOn.includes(id)) {
    return {
      error: 'self_dependency',
      detail: `模块 ${id} 不能依赖自身（domain-model §2.4「不得成环」）。`,
    };
  }
  const edges = new Map(catalog.map((module) => [module.id, module.depends_on]));
  edges.set(id, dependsOn);
  const cycle = findCycleThrough(edges, id);
  if (cycle) {
    return {
      error: 'module_dependency_cycle',
      detail:
        `该写入会形成模块依赖环：${cycle.join(' → ')}。` +
        `domain-model §2.4「约束 → 约束：不得成环」；请改为不构成环的依赖方向。`,
    };
  }
}

const moduleRepo = new SystemModuleRepository();

/**
 * 模块作用域前置校验：模块身份是 `(product_id, slug)` 复合键，
 * 因此**必须**由产品键校验父作用域——仅凭 slug 无从判断归属。
 * 跨空间/未归属一律 403（写）或空/null（读，由各处理器处理）。
 */
async function productInScope(c: Context<ScopeEnv>, productId: string): Promise<boolean> {
  return (await workspaceOfProduct(productId)) === scopeOf(c);
}

export const systemModulesRoutes = new Hono<ScopeEnv>()
  .use('*', requireWorkspace())
  // GET /api/system-modules?productId=
  .get('/', zValidator('query', productQuerySchema), async (c) => {
    const { productId } = c.req.valid('query');
    if (!(await productInScope(c, productId))) return c.json([]);
    const modules = await moduleRepo.findByProductId(productId);
    return c.json(modules.map((m) => ({ ...m })));
  })
  // GET /api/system-modules/:id?productId= —— 模块身份是 (产品, slug)，单凭 slug 无法定位
  .get('/:id', zValidator('query', productQuerySchema), async (c) => {
    const { productId } = c.req.valid('query');
    if (!(await productInScope(c, productId))) return c.json(null);
    const mod = await moduleRepo.findById(productId, c.req.param('id'));
    if (!mod) return c.json({ error: 'module not found' }, 404);
    return c.json(mod);
  })
  // PUT /api/system-modules/:id —— 幂等 upsert（按 (产品, slug) 定位）
  .put('/:id', zValidator('json', upsertSystemModuleSchema), async (c) => {
    const input = c.req.valid('json');
    const id = c.req.param('id');
    if (!(await productInScope(c, input.product_id))) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, '目标产品不在当前工作空间', 403);
    }
    if (input.id !== id) {
      return c.json({ error: 'body.id 与路径 id 不一致' }, 400);
    }
    // 先查后写：区分「新建」（增 = 高影响）与「更新」（模块定义刷新，同样改变
    // 结构认知——但随代码演进持续更新是模块目录的天性（§6.4），只在新建/删除记账，
    // 更新不记以免账本被例行维护噪音淹没）。
    const existing = await moduleRepo.findById(input.product_id, id);
    const dependencyError = await validateModuleDependencies(input.product_id, id, input.depends_on);
    if (dependencyError) return c.json(dependencyError, 400);

    await moduleRepo.upsert(input, input.product_id);
    if (!existing) {
      await recordConstraintWrite({
        entityType: 'system_module',
        entityId: id,
        // 模块是复合键：必须带产品键，否则证据无法解析 scope（fail-closed 不可见）
        ownerProductId: input.product_id,
        action: `新增模块「${input.name}」（产品 ${input.product_id}）`,
        provenance: input.provenance,
      });
    }
    return c.json({ success: true, id });
  })
  // PATCH /api/system-modules/:id?productId= —— 局部更新，不创建缺失模块
  .patch(
    '/:id',
    zValidator('query', productQuerySchema),
    zValidator('json', patchSystemModuleSchema),
    async (c) => {
      const { productId } = c.req.valid('query');
      const input = c.req.valid('json');
      const id = c.req.param('id');
      if (!(await productInScope(c, productId))) {
        return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, '目标产品不在当前工作空间', 403);
      }
      const existing = await moduleRepo.findById(productId, id);
      if (!existing) return c.json({ error: 'module not found' }, 404);

      const dependencyError = await validateModuleDependencies(
        productId,
        id,
        input.depends_on ?? existing.depends_on
      );
      if (dependencyError) return c.json(dependencyError, 400);

      await moduleRepo.update(productId, id, input);
      return c.json({ success: true, id });
    }
  )
  // DELETE /api/system-modules/:id?productId= —— 同上，必须带产品上下文
  .delete('/:id', zValidator('query', productQuerySchema), async (c) => {
    const { productId } = c.req.valid('query');
    const id = c.req.param('id');
    if (!(await productInScope(c, productId))) {
      return workspaceError(c, WORKSPACE_ERROR_CODES.MISMATCH, '目标产品不在当前工作空间', 403);
    }
    const existing = await moduleRepo.findById(productId, id);
    await moduleRepo.delete(productId, id);
    // 删模块 = 移除一条结构认知（高影响）；既有引用按 §6.4.2 不清理，悬空靠扫描报告
    await recordConstraintWrite({
      entityType: 'system_module',
      entityId: id,
      ownerProductId: productId,
      action: `删除模块「${existing?.name ?? id}」（产品 ${productId}）`,
    });
    return c.json({ success: true });
  });
