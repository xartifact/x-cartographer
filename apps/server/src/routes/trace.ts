// Trace REST routes —— 约束追溯（docs/design/domain-model.md §2.3 两分的读路径）
// 纯读、零裁决（§3.5）：把 story/module/adr/task 的既有引用 join 成一条链。

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { traceByQuery } from '../lib/trace';
import { productIdOfAdr, productIdOfStory, workspaceOfProduct } from '@x-cartographer/db';
import { requireWorkspace, scopeOf, type ScopeEnv } from '../middleware/workspace-scope';

const traceQuerySchema = z.object({
  storyId: z.string().optional(),
  moduleId: z.string().optional(),
  adrId: z.string().optional(),
  /** 模块追踪必须带产品键（模块身份是复合键），其余类型可省略（经父链解析） */
  productId: z.string().optional(),
});

export const traceRoutes = new Hono<ScopeEnv>()
  .use('*', requireWorkspace())
  // GET /api/trace?storyId=&productId= | moduleId=&productId= | adrId=（三选一）
  //
  // 入口实体必须先解析到本空间：跨空间/无法解析一律 400（不返回任何链条内容）。
  // moduleId 需要 productId 才能定位（模块身份是复合键）。
  .get('/', zValidator('query', traceQuerySchema), async (c) => {
    const workspaceId = scopeOf(c);
    const query = c.req.valid('query');
    const productId =
      query.productId ??
      (query.storyId ? await productIdOfStory(query.storyId) : null) ??
      (query.adrId ? await productIdOfAdr(query.adrId) : null) ??
      null;
    if (!productId || (await workspaceOfProduct(productId)) !== workspaceId) {
      return c.json({ error: 'entity not found in current workspace' }, 400);
    }
    const result = await traceByQuery(query);
    if ('error' in result) return c.json({ error: result.error }, 400);
    return c.json(result);
  });
